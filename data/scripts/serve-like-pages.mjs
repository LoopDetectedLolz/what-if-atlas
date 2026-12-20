/**
 * Serve dist/ the way the live site is actually served, for testing the
 * service worker.
 *
 *   node data/scripts/serve-like-pages.mjs        # after `npm run build`
 *   http://127.0.0.1:4178/what-if-atlas/
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * ⚠️ `npm run preview` CANNOT TEST THE SERVICE WORKER, because the worker's
 * behaviour is driven entirely by response headers vite preview does not send.
 * public/sw.js decides whether a cached copy is stale from the origin's own
 * `Cache-Control: max-age`, refreshes it with a conditional request that is
 * only cheap if the origin answers `304`, and stores it through a Cache API
 * that honours `Vary` when matching. Vite preview sends no max-age, no ETag
 * and no Vary, so against it every branch of that logic takes a path it would
 * never take in production — and a worker bug sails through.
 *
 * The values here are MEASURED from https://networkfieldnotes.com/what-if-atlas/
 * (GitHub Pages behind Cloudflare), not guessed:
 *
 *   .js .css .woff2 .png .gz   Cache-Control: max-age=14400
 *   everything else            Cache-Control: max-age=600
 *   everything                 ETag (weak), Last-Modified, Date,
 *                              Vary: Accept-Encoding, Accept-Ranges
 *
 * The split is by EXTENSION, not by directory — it is Cloudflare's default
 * cacheable-extension list, so `assets/main-<hash>.js` gets 14400 while
 * `assets/maplibre-gl-worker-<hash>.mjs` sitting beside it gets 600, because
 * `.mjs` is not on that list. index.html, the JSON and the manifest get 600.
 * Measured from the live cache after a deploy, after an earlier version of
 * this file guessed 600 for everything under `assets/` and was wrong.
 *
 * It makes no difference to the worker, which takes `assets/*` cache-first on
 * the strength of the content hash and never reads their max-age at all — but
 * a fixture that misreports production is how this class of bug starts.
 *
 * Range requests are answered because PMTiles reads archives by range and the
 * map renders nothing without them. Suffix ranges (`bytes=-500`, the directory
 * at the tail of an archive) are supported, as in vite.config.ts.
 *
 * This is a test fixture, not a deployment target: no compression, no HTTPS, no
 * concurrency limits. Note that a service worker needs a secure context, and
 * 127.0.0.1 counts as one — `localhost` does too, but an IP on the LAN does
 * not, so testing from a real iPad needs a tunnel rather than this.
 */

import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { resolve, extname } from 'node:path';

const ROOT = resolve('dist');
const BASE = '/what-if-atlas/';
const portArg = process.argv.indexOf('--port');
const PORT = Number(portArg > -1 ? process.argv[portArg + 1] : process.env.PORT || 4178);

/**
 * Reproduce the production bug on demand.
 *
 *   BREAK_FIRST_RANGE=countries,borders node data/scripts/serve-like-pages.mjs
 *
 * Break archives that are DRAWN AT THE OPENING VIEW, or the damage is invisible
 * and the test is a no-op: `urban` first renders at zoom 8 and `provinces` at
 * 4.5, so killing either leaves zoom 3.4 looking perfectly correct.
 *
 * Cloudflare sometimes answers the first, cold range request for an archive
 * with `200` and the whole file instead of a `206` — see PLAN.md section 18.
 * It cannot be provoked against the real CDN (a deliberately cold cache key
 * still returns `206`), so the only way to regression-test the retry in a real
 * browser is to be the misbehaving server.
 *
 * Named archives get exactly one bad answer each, then behave — which is what
 * production does, and what makes the retry sufficient.
 */
const breakArg = process.argv.indexOf('--break');
const BREAK = new Set(
  (breakArg > -1 ? process.argv[breakArg + 1] : process.env.BREAK_FIRST_RANGE || '')
    .split(',').map((s) => s.trim()).filter(Boolean),
);
const broken = new Set();

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  // Not a lie about compression: the archives are named .gz to stop Pages
  // gzipping them and then slicing ranges out of the compressed copy. See
  // PLAN.md section 8.
  '.gz': 'application/gzip',
};

/** The two values the live site actually uses, split by extension. */
const maxAge = (rel) => (/\.(?:js|css|woff2|png|svg|gz)$/.test(rel) ? 14400 : 600);

createServer((req, res) => {
  const path = decodeURIComponent((req.url || '').split('?')[0]);
  if (!path.startsWith(BASE)) {
    // Everything outside the app's subpath is the blog's, and is not here.
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('outside the app scope\n');
    return;
  }

  let rel = path.slice(BASE.length) || 'index.html';
  if (rel.endsWith('/')) rel += 'index.html';
  const file = resolve(ROOT, rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }

  let st;
  try { st = statSync(file); } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found\n'); return; }
  if (st.isDirectory()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not a file\n'); return; }

  // Pages derives its ETag from the content; mtime+size is enough to make it
  // change exactly when the file does, which is all the worker depends on.
  const etag = `W/"${st.mtimeMs.toString(16)}-${st.size.toString(16)}"`;
  const headers = {
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Cache-Control': `max-age=${maxAge(rel)}`,
    'Vary': 'Accept-Encoding',
    'ETag': etag,
    'Last-Modified': new Date(st.mtimeMs).toUTCString(),
    'Date': new Date().toUTCString(),
    'Accept-Ranges': 'bytes',
  };

  // The conditional answer. refresh() in sw.js forces `cache: 'no-cache'`
  // precisely so an unchanged labels.json costs this and not its megabyte.
  if (req.headers['if-none-match'] === etag) {
    console.log(`304 ${rel}`);
    res.writeHead(304, headers).end();
    return;
  }

  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));

  // The one bad answer, if this archive is on the list and has not had it yet.
  const archive = /tiles\/([\w-]+)\.pmtiles/.exec(rel)?.[1];
  if (range && archive && BREAK.has(archive) && !broken.has(archive)) {
    broken.add(archive);
    console.log(`200 ${rel} (IGNORING Range, as Cloudflare sometimes does)`);
    res.writeHead(200, { ...headers, 'Content-Length': String(st.size) });
    createReadStream(file).pipe(res);
    return;
  }

  if (range) {
    const [, rawStart, rawEnd] = range;
    const start = rawStart === '' ? st.size - Number(rawEnd) : Number(rawStart);
    const end = rawStart === '' || rawEnd === '' ? st.size - 1 : Math.min(Number(rawEnd), st.size - 1);
    if (!(start >= 0) || start > end || start >= st.size) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` }).end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Content-Length': String(end - start + 1),
    });
    createReadStream(file, { start, end }).pipe(res);
    return;
  }

  console.log(`200 ${rel} (${st.size}b)`);
  res.writeHead(200, { ...headers, 'Content-Length': String(st.size) });
  createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`serving ${ROOT} like Pages at http://127.0.0.1:${PORT}${BASE}`);
});
