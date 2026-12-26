/* Shared by the password page, the service worker and the Pyodide worker of the online bookshelf (reader/shelf).
   Defines self.Shelf. IndexedDB "kr-shelf":
     kv  "key"           { key: CryptoKey (AES-GCM, not extractable), salt, iter }: this device is unlocked
         "mirror"        { root: FileSystemDirectoryHandle, where }: the folder 「⬇ 更新到本地文件夹」 writes (mirror.js)
     ov  "file:<path>"   { text, commit, ts }  a note as this device committed it to GitHub
         "api:<vpath>"   { body, commit, ts }  the matching /api/section and /api/tree answers
   The overlay (ov) is what this device wrote that the published site does not contain yet; an entry is dropped
   once the site's manifest lists its commit among the built ones (or after 7 days). */
(() => {
  const enc = new TextEncoder(), dec = new TextDecoder();
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('kr-shelf', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('ov'); };
    r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); dbp = null; }; res(r.result); };
    r.onerror = () => { dbp = null; rej(r.error); };
  }));
  const done = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const committed = (t) => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); });
  const store = async (name, mode) => (await db()).transaction(name, mode).objectStore(name);

  async function get(name, key) { return done((await store(name)).get(key)); }
  async function put(name, key, val) { const s = await store(name, 'readwrite'); s.put(val, key); return committed(s.transaction); }
  async function del(name, key) { const s = await store(name, 'readwrite'); s.delete(key); return committed(s.transaction); }
  async function clear(name) { const s = await store(name, 'readwrite'); s.clear(); return committed(s.transaction); }
  async function entries(name) {
    const s = await store(name);
    const [k, v] = await Promise.all([done(s.getAllKeys()), done(s.getAll())]);
    return k.map((x, i) => [x, v[i]]);
  }

  async function deriveKey(password, site) {
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(site.salt), iterations: site.iter }, base, 512);
    return crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['decrypt']);
  }
  const open = (key, buf) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, key, buf.slice(12));
  const gunzip = (buf) => new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  // a wrong password (or a site rebuilt under a new one) fails the GCM check with an OperationError
  const isWrongKey = (err) => !!err && err.name === 'OperationError';

  async function site(base) {
    const r = await fetch(base + 'site.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('site.json HTTP ' + r.status);
    return r.json();
  }
  async function manifest(base, key, s) {
    const r = await fetch(base + s.manifest);
    if (!r.ok) throw new Error('manifest HTTP ' + r.status);
    return JSON.parse(dec.decode(await gunzip(await open(key, await r.arrayBuffer()))));
  }
  // blob names are content hashes, so a cached blob never goes stale. keep = false: use the cache but don't fill it
  // (the local-folder copy reads every file once)
  async function readBlob(base, key, name, keep, signal, onProgress, cacheMode = 'default') {
    const url = base + 'b/' + name;
    let cache = null;
    try { cache = await caches.open('kr-shelf-b'); } catch (_) { /* no Cache Storage (private mode) */ }
    const cached = cache && await cache.match(url).catch(() => null);
    const r = cached || await fetch(url, { signal, cache: cacheMode });
    if (!r.ok) throw Object.assign(new Error('blob HTTP ' + r.status), { status: r.status });
    if (onProgress && !cached) onProgress();
    const data = onProgress && r.body && !cached
      ? await new Response(r.body.pipeThrough(new TransformStream({
          transform(chunk, out) { onProgress(); out.enqueue(chunk); },
        }))).arrayBuffer()
      : await r.arrayBuffer();
    let plain;
    try { plain = await open(key, data); }
    catch (err) {
      if (cached) await cache.delete(url).catch(() => {});
      throw err;
    }
    if (!cached && cache && keep) await cache.put(url, new Response(data)).catch(() => {});
    return plain;
  }
  async function blob(base, key, ent, keep = true, signal) {
    // Folder sync needs the original file, while playback uses just the requested range.
    if (ent[5]) return new Response(videoStream(base, key, ent, 0, ent[1], keep, signal)).arrayBuffer();
    const plain = await readBlob(base, key, ent[0], keep, signal);
    return ent[3] ? gunzip(plain) : plain;
  }

  // Retry the interrupted chunk only, with idle-progress timeout and cancellation-safe in-flight dedup.
  // Keep prefetch=1 (max 2 concurrent chunks): measured 672 KB/s on GitHub Pages vs 77 KB/s congestion at 4x.
  const PART_TIMEOUT_MS = 10000, PART_MAX_RETRIES = 3, PART_RETRY_BASE_MS = 300, STREAM_PREFETCH = 1;
  const abortError = () => new DOMException('Cancelled', 'AbortError');
  const inflightParts = new Map(); // url -> { key, keep, ac, waiters, promise }

  function sleepAbortable(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(abortError());
      const onAbort = () => { clearTimeout(t); reject(abortError()); };
      const t = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function fetchVideoPart(base, key, name, getKeep, signal) {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw abortError();
      const req = new AbortController(), abort = () => req.abort();
      signal.addEventListener('abort', abort, { once: true });
      let timer;
      const reset = () => { clearTimeout(timer); timer = setTimeout(abort, PART_TIMEOUT_MS); };
      reset();
      try {
        return await readBlob(base, key, name, getKeep(), req.signal, reset, attempt === 0 ? 'default' : 'no-store');
      } catch (err) {
        const transient = err.name === 'TypeError' || err.name === 'AbortError'
          || err.status >= 500 || err.status === 408 || err.status === 429;
        if (signal.aborted || attempt >= PART_MAX_RETRIES || !transient) throw err;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
      await sleepAbortable(PART_RETRY_BASE_MS * (attempt + 1), signal);
    }
  }

  function videoPart(base, key, name, keep, signal) {
    if (signal && signal.aborted) return Promise.reject(abortError());
    const url = base + 'b/' + name;
    let entry = inflightParts.get(url);
    if (!entry || entry.key !== key) {
      const ac = new AbortController();
      const next = { key, keep: !!keep, ac, waiters: 0, promise: null };
      next.promise = fetchVideoPart(base, key, name, () => next.keep, ac.signal).finally(() => {
        if (inflightParts.get(url) === next) inflightParts.delete(url);
      });
      next.promise.catch(() => {});
      inflightParts.set(url, next);
      entry = next;
    } else if (keep) {
      entry.keep = true;
    }
    entry.waiters += 1;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        entry.waiters -= 1;
        if (entry.waiters <= 0) {
          if (inflightParts.get(url) === entry) inflightParts.delete(url);
          entry.ac.abort();
        }
        reject(abortError());
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (data) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          entry.waiters -= 1;
          resolve(data);
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          entry.waiters -= 1;
          reject(err);
        },
      );
    });
  }

  // MP4 entries append the chunk size and ordered blob names. Authenticate complete chunks
  // with bounded lookahead prefetch within [start, end), keeping probes single-chunk. `end` is exclusive.
  function videoStream(base, key, ent, start, end, keep, signal, onFailure, opts = {}) {
    const size = ent[4], names = ent[5], controller = new AbortController();
    const prefetch = Math.max(0, opts.prefetch ?? STREAM_PREFETCH);
    const lastIdx = start < end ? Math.floor((end - 1) / size) : -1;
    const inflight = new Map();
    if (opts.firstData !== undefined && Number.isInteger(opts.firstIndex)) {
      inflight.set(opts.firstIndex, Promise.resolve(opts.firstData));
    }
    const cleanup = () => {
      controller.abort();
      inflight.clear();
      if (signal) signal.removeEventListener('abort', cleanup);
    };
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', cleanup, { once: true });
    }
    const warm = (fromIdx) => {
      if (controller.signal.aborted) return;
      const stopIdx = Math.min(lastIdx, fromIdx + prefetch);
      for (let k = fromIdx; k <= stopIdx; k++) {
        if (!inflight.has(k)) {
          const p = videoPart(base, key, names[k], keep, controller.signal);
          p.catch(() => {});
          inflight.set(k, p);
        }
      }
    };
    return new ReadableStream({
      async pull(out) {
        if (signal && signal.aborted) cleanup();
        if (start < end) {
          const i = Math.floor(start / size), offset = start % size;
          warm(i);
          let data;
          try {
            data = await inflight.get(i);
          } catch (err) {
            inflight.delete(i);
            if (!controller.signal.aborted && onFailure) onFailure(err);
            cleanup();
            throw err;
          }
          const len = Math.min(size - offset, end - start);
          out.enqueue(new Uint8Array(data, offset, len));
          start += len;
          if (start >= end || Math.floor(start / size) !== i) {
            inflight.delete(i);
            if (start < end) warm(Math.floor(start / size));
          }
        }
        if (start >= end) {
          cleanup();
          out.close();
          if (opts.onDone) opts.onDone();
        }
      },
      cancel: cleanup,
    });
  }

  async function prune(man) {
    const built = new Set(man.recent || []), now = Date.now();
    for (const [k, v] of await entries('ov')) {
      if (!v || built.has(v.commit) || now - (v.ts || 0) > 7 * 864e5) await del('ov', k);
    }
  }
  async function pruneCache(base, man) {
    const keep = new Set();
    for (const e of Object.values(man.files)) for (const name of e[5] || [e[0]]) keep.add(base + 'b/' + name);
    const cache = await caches.open('kr-shelf-b');
    for (const r of await cache.keys()) if (!keep.has(new URL(r.url).pathname)) await cache.delete(r);
  }
  async function forget() {
    await Promise.all([del('kv', 'key'), clear('ov'), caches.delete('kr-shelf-b').catch(() => {})]);
  }

  self.Shelf = { get, put, del, clear, entries, deriveKey, isWrongKey, site, manifest, blob, videoPart, videoStream, prune, pruneCache, forget };
})();
