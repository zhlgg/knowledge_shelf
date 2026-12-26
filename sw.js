/* Service worker of the online bookshelf (reader/shelf). Answers the reader's absolute URLs — /static/ /raw/
   /api/tree /api/section /api/glossary /arxiv-pdf/ — from the encrypted blobs, so reader/static runs unchanged.
   Navigations to the site root get the reader once this device is unlocked, else the password page (index.html
   from the network). /api/search, /api/comment and the chat never reach here: shim.js answers them in the page. */
importScripts('./crypt.js');

const BASE = new URL('./', self.location.href).pathname;
const ROUTES = ['/static/', '/raw/', '/api/', '/arxiv-pdf/'];
const SERVED_API = (k) => k === 'api/tree' || k === 'api/glossary' || k.startsWith('api/section/')
  || k.startsWith('api/novel/');
let cur = null;        // { key, salt, site, man, at }
let loading = null;
let lastErr = '';      // why the last load failed, when it was not a wrong key

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('message', (e) => { if (e.data === 'reset') cur = null; });

// the manifest is re-read on every navigation and at most every 5 min otherwise; offline, the last one stays
function load(fresh) {
  if (cur && !fresh && Date.now() - cur.at < 300e3) return Promise.resolve(cur);
  return loading || (loading = (async () => {
    try {
      const st = await Shelf.get('kv', 'key');
      if (!st) return (cur = null);
      const site = await Shelf.site(BASE);
      if (cur && cur.site.manifest === site.manifest && cur.salt === st.salt) { cur.at = Date.now(); return cur; }
      const man = await Shelf.manifest(BASE, st.key, site);
      cur = { key: st.key, salt: st.salt, site, man, at: Date.now() };
      lastErr = '';
      Shelf.prune(man).catch(() => {});
      Shelf.pruneCache(BASE, man).catch(() => {});
      return cur;
    } catch (err) {
      if (Shelf.isWrongKey(err)) cur = null;
      else lastErr = err.message || String(err);
      return cur;
    } finally {
      loading = null;
    }
  })());
}

// Hosted in a sub-folder (user.github.io/shelf/), the reader's absolute URLs also arrive as /shelf/static/… etc.:
// shim.js moves the pdf.js worker and new-tab /raw/ links there, so they fall inside this worker's scope
function route(pathname) {
  if (BASE !== '/' && pathname.startsWith(BASE)) {
    const p = '/' + pathname.slice(BASE.length);
    if (ROUTES.some((r) => p.startsWith(r))) return p;
  }
  return ROUTES.some((r) => pathname.startsWith(r)) ? pathname : null;
}

const MAX_RANGE_CHUNKS = 4; // cap each 206 window to 2 MB so SW streams close in ~2-3s (avoids 30s SW idle kill)
const WARM_CHUNKS = 2;      // pre-warm next 1 MB into Cache Storage after each 206 finishes
let warmCtrl = null;
let warmKey = '';

function scheduleWarm(fetchEvent, key, cryptoKey, ent, fromIdx) {
  const names = ent[5], total = names.length;
  if (fromIdx >= total) return;
  if (warmCtrl && warmKey !== key) { warmCtrl.abort(); warmCtrl = null; }
  if (warmCtrl) warmCtrl.abort();
  const ctrl = new AbortController();
  warmCtrl = ctrl;
  warmKey = key;
  const task = (async () => {
    const end = Math.min(total, fromIdx + WARM_CHUNKS);
    for (let i = fromIdx; i < end; i++) {
      if (ctrl.signal.aborted) return;
      try { await Shelf.videoPart(BASE, cryptoKey, names[i], true, ctrl.signal); }
      catch (_) { return; }
    }
  })().finally(() => { if (warmCtrl === ctrl) warmCtrl = null; });
  if (fetchEvent && fetchEvent.waitUntil) fetchEvent.waitUntil(task);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (e.request.mode === 'navigate' && (url.pathname === BASE || url.pathname === BASE + 'index.html')) {
    e.respondWith(page(e.request, url));
    return;
  }
  const path = route(url.pathname);
  if (path) {
    e.respondWith(serve(e.request, path, url.searchParams, e));
  } else if (url.pathname.startsWith(BASE) && e.request.method === 'GET' && e.request.mode !== 'navigate'
             && !/^[bm]\//.test(url.pathname.slice(BASE.length))) {
    // this site's own code (shim.js, worker.js, py/…) must match the service worker after a deploy: revalidate it;
    // b/ and m/ are named by their content and stay cached
    e.respondWith(fetch(e.request, { cache: url.pathname === BASE + 'site.json' ? 'no-store' : 'no-cache' }));
  }
});

async function page(request, url) {
  // an old bookmark or form left the password in the URL: send the browser to the same page without it, so it never
  // reaches the network (the fragment — the reader's route — is kept)
  const key = (kv) => { try { return decodeURIComponent(kv.split('=')[0].replace(/\+/g, ' ')); } catch (_) { return kv; } };
  const all = url.search.slice(1).split('&').filter(Boolean);
  const kept = all.filter((kv) => key(kv).trim().toLowerCase() !== 'password');
  if (kept.length !== all.length) return Response.redirect(url.origin + url.pathname + (kept.length ? '?' + kept.join('&') : '') + url.hash, 303);
  if (url.searchParams.has('logout')) return fetch(request);
  const c = await load(true);
  const ent = c && c.man.files['static/index.html'];
  if (!ent) return fetch(request);
  try {
    const body = await Shelf.blob(BASE, c.key, ent);
    // Record the version actually served, not a second network read that might already see the next release.
    const html = new TextDecoder().decode(body).replace('<head>',
      `<head><meta name="kr-release" content="${encodeURIComponent(c.site.manifest)}">`);
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  } catch (_) {
    return fetch(request);
  }
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj),
  { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

async function serve(request, path, params, fetchEvent) {
  if (path.startsWith('/arxiv-pdf/')) return arxiv(request, path.slice('/arxiv-pdf/'.length));
  let c = await load(false);
  if (!c) return lastErr ? json({ error: '暂时打不开书架：' + lastErr }, 503) : json({ error: '书架还没解锁' }, 401);
  let key;
  try { key = decodeURIComponent(path.slice(1)); } catch (_) { return json({ error: 'bad path' }, 400); }
  if (key === 'api/section') key = 'api/section/' + (params.get('id') || '');
  // 小说区：本地那套是 /api/novel/book?id=… 和 /api/novel/chapter?book=…&file=…，
  // 网页版没有磁盘，答案在构建时就按路径存好了，所以把查询参数搬进路径。
  if (key === 'api/novel/book') key = 'api/novel/book/' + (params.get('id') || '');
  if (key === 'api/novel/chapter') {
    key = 'api/novel/chapter/' + (params.get('book') || '') + '/' + (params.get('file') || '');
  }
  if (key.startsWith('api/')) {
    if (!SERVED_API(key)) return json({ error: '网页版没有这个接口' }, 404);
    const ov = await Shelf.get('ov', 'api:' + key).catch(() => null);
    if (ov) return json(ov.body);
  }
  let ent = c.man.files[key];
  if (!ent && Date.now() - c.at > 5000) {
    c = await load(true);
    if (!c) return json({ error: '书架还没解锁' }, 401);
    ent = c.man.files[key];
  }
  if (!ent) {
    return key.startsWith('api/section/') ? json({ error: 'section not found', id: params.get('id') }, 404)
      : new Response('Not found', { status: 404 });
  }
  if (ent[5]) {
    const range = request.headers.get('Range');
    const parseRange = (e) => {
      const sz = e[1];
      let [lo, hi] = range ? byteRange(sz, range) : [0, sz - 1];
      const invalid = Boolean(range && (lo < 0 || lo > hi));
      if (!invalid && range && request.method !== 'HEAD') {
        const firstChunk = Math.floor(lo / e[4]);
        const capHi = Math.min(sz - 1, (firstChunk + MAX_RANGE_CHUNKS) * e[4] - 1);
        if (hi > capHi) hi = capHi;
      }
      return { size: sz, a: lo, b: hi, invalid };
    };
    const makeHeaders = (e, s) => {
      const h = {
        'Content-Type': e[2], 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
        'Content-Length': String(s.b - s.a + 1),
      };
      if (range) h['Content-Range'] = `bytes ${s.a}-${s.b}/${s.size}`;
      return h;
    };
    let span = parseRange(ent);
    if (span.invalid) return invalidRange(span.size);
    if (request.method === 'HEAD') {
      return new Response(null, { status: range ? 206 : 200, headers: makeHeaders(ent, span) });
    }
    if (warmCtrl && warmKey !== key) { warmCtrl.abort(); warmCtrl = null; }
    let firstIndex = Math.floor(span.a / ent[4]);
    let firstData;
    try {
      firstData = await Shelf.videoPart(BASE, c.key, ent[5][firstIndex], true, request.signal);
    } catch (err) {
      if (request.signal.aborted) throw err;
      if (err.status === 404) {
        c.at = 0;
        // A replacement video drops old chunks: recover transparently from byte 0, never splice two versions mid-stream.
        if (span.a === 0) {
          c = await load(true);
          ent = c && c.man.files[key];
          if (!ent || !ent[5]) return new Response('Not found', { status: 404 });
          span = parseRange(ent);
          if (span.invalid) return invalidRange(span.size);
          firstIndex = 0;
          try {
            firstData = await Shelf.videoPart(BASE, c.key, ent[5][0], true, request.signal);
          } catch (e2) {
            if (request.signal.aborted) throw e2;
            return new Response(String(e2.message || e2), {
              status: e2.status === 404 ? 404 : 502,
              headers: { 'Cache-Control': 'no-store' },
            });
          }
        } else {
          return new Response('Video updated', { status: 503, headers: { 'Cache-Control': 'no-store' } });
        }
      } else {
        return new Response(String(err.message || err), { status: 502, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    const endIndex = Math.floor(span.b / ent[4]);
    const shouldWarm = Boolean(range && (span.b - span.a + 1 >= ent[4] || span.a > 0));
    const onDone = shouldWarm ? () => scheduleWarm(fetchEvent, key, c.key, ent, endIndex + 1) : undefined;
    const stream = Shelf.videoStream(BASE, c.key, ent, span.a, span.b + 1, true, request.signal,
      () => { c.at = 0; }, { firstIndex, firstData, onDone });
    return new Response(stream, { status: range ? 206 : 200, headers: makeHeaders(ent, span) });
  }
  let body;
  try {
    body = await Shelf.blob(BASE, c.key, ent, true, request.signal);
  } catch (err) {
    if (request.signal.aborted) throw err;
    // the site was rebuilt and this blob is gone: take the new manifest and try once more
    c = await load(true);
    ent = c && c.man.files[key];
    if (!ent) return new Response('Not found', { status: 404 });
    try { body = await Shelf.blob(BASE, c.key, ent, true, request.signal); } catch (e) { return new Response(String(e.message || e), { status: 502 }); }
  }
  return new Response(body, { headers: { 'Content-Type': ent[2], 'Cache-Control': 'no-cache' } });
}

// The paper view's PDF, the exact arXiv version the notes were anchored on. arXiv sends CORS headers and honours
// Range, so pdf.js can fetch just the pages it needs. arXiv answers preflights without CORS headers, though, so a
// browser that preflights Range gets the whole file once instead, and its ranges are cut from that.
const pdfs = new Map();      // version → Promise<Blob>, the last few whole files
async function arxiv(request, version) {
  if (!/^[\w.\/-]+v\d+$/.test(version)) return new Response('bad arXiv id', { status: 400 });
  const src = 'https://arxiv.org/pdf/' + version;
  const range = request.headers.get('Range');
  try {
    if (range && !pdfs.has(version)) {
      try {
        return pass(await fetch(src, { headers: { Range: range }, mode: 'cors', credentials: 'omit', signal: request.signal }));
      } catch (err) {
        if (request.signal.aborted) throw err;
      }
    }
    if (range) return cut(await whole(src, version), range);
    return pass(await fetch(src, { mode: 'cors', credentials: 'omit', signal: request.signal }));
  } catch (err) {
    return new Response('arXiv unreachable: ' + err.message, { status: 502 });
  }
}

function pass(r) {
  const h = new Headers({ 'Content-Type': 'application/pdf', 'Accept-Ranges': 'bytes' });
  for (const k of ['Content-Length', 'Content-Range']) { const v = r.headers.get(k); if (v) h.set(k, v); }
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}

function whole(src, version) {
  if (!pdfs.has(version)) {
    const p = fetch(src, { mode: 'cors', credentials: 'omit' })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); });
    p.catch(() => pdfs.delete(version));
    pdfs.set(version, p);
    while (pdfs.size > 3) pdfs.delete(pdfs.keys().next().value);
  }
  return pdfs.get(version);
}

function byteRange(size, range) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
  let a = -1, b = -1;
  if (m && m[1] !== '') { a = +m[1]; b = m[2] === '' ? size - 1 : Math.min(+m[2], size - 1); }
  else if (m && m[2] !== '') { a = Math.max(0, size - +m[2]); b = size - 1; }
  return [a, b];
}

const invalidRange = (size) => new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });

function cut(blob, range) {
  const size = blob.size, [a, b] = byteRange(size, range);
  if (a < 0 || a > b) return invalidRange(size);
  return new Response(blob.slice(a, b + 1), { status: 206, headers: { 'Content-Type': 'application/pdf', 'Accept-Ranges': 'bytes',
    'Content-Length': String(b - a + 1), 'Content-Range': `bytes ${a}-${b}/${size}` } });
}
