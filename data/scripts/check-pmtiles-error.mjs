/**
 * Guards the PMTiles retry in src/map/tiles.ts.
 *
 *   node data/scripts/check-pmtiles-error.mjs
 *
 * ── Why a script and not a type ────────────────────────────────────────────
 *
 * The retry has to recognise one specific failure, and PMTiles throws it as a
 * bare `Error` with nothing on it but a message. So `worthRetrying` matches on
 * that message, and `tsc` will never notice when a PMTiles upgrade rewords it:
 * the retry would simply stop retrying, silently, and the archive that lost
 * the race would go back to being dead for the life of the page.
 *
 * This provokes the real error out of the real library and checks the fix
 * still recognises it — plus the two facts the fix is premised on, each of
 * which could quietly stop being true:
 *
 *   - a failing read really is unrecoverable without this, because PMTiles
 *     caches the REJECTED promise and never calls the network again;
 *   - the archives are discovered from the style, so adding one to the style
 *     cannot leave it unprotected.
 *
 * Nothing here touches the network: `fetch` is stubbed throughout.
 */

import { build } from 'esbuild';
import { FetchSource, PMTiles } from 'pmtiles';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let failures = 0;
const ok = (name, got, want) => {
  const good = Object.is(got, want);
  if (!good) failures++;
  console.log(`${good ? 'ok  ' : 'FAIL'}  ${name}${good ? '' : `   got ${got}, want ${want}`}`);
};

/** src/map/tiles.ts is TypeScript; compile it the way the app would. */
async function loadTiles() {
  const out = await build({
    entryPoints: ['src/map/tiles.ts'],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    // Types only at runtime, and never imported for real.
    external: ['maplibre-gl'],
  });
  // ⚠️ To a FILE, not a `data:` url. An error thrown inside a module imported
  // from a data url puts the entire base64 of the bundle in the stack trace —
  // 117 KB of it the first time this script caught a real regression, which
  // buried the one line saying what had gone wrong.
  const dir = mkdtempSync(join(tmpdir(), 'atlas-tiles-'));
  const file = join(dir, 'tiles.mjs');
  writeFileSync(file, out.outputFiles[0].text);
  return import(pathToFileURL(file).href);
}

/** A response shaped like the one Cloudflare actually sent. */
function wholeFile(bytes = 2909111) {
  return new Response(new Uint8Array(16).buffer, {
    status: 200,
    headers: { 'Content-Length': String(bytes) },
  });
}

function partial(len = 16384) {
  const body = new Uint8Array(len);
  // Enough of a PMTiles v3 header that the library will parse it.
  new DataView(body.buffer).setUint16(0, 19792, true);
  body[7] = 3;
  return new Response(body, {
    status: 206,
    headers: { 'Content-Length': String(len), 'Content-Range': `bytes 0-${len - 1}/2909111` },
  });
}

const realFetch = globalThis.fetch;
const restore = () => { globalThis.fetch = realFetch; };

console.log('-- the message the retry matches on --');
{
  globalThis.fetch = async () => wholeFile();
  let message = '(did not throw)';
  try {
    await new FetchSource('https://example.test/a.pmtiles').getBytes(0, 16384);
  } catch (err) {
    message = err.message;
  }
  restore();
  console.log(`     PMTiles says: "${message}"`);
  ok('a 200 to a range request still throws', message !== '(did not throw)', true);
  ok('and still contains the matched phrase', message.includes('content-length exceeding request'), true);
}

console.log('\n-- and why that matters: PMTiles will not try again by itself --');
{
  let calls = 0;
  const source = {
    getKey: () => 'https://example.test/a.pmtiles',
    getBytes: async () => {
      calls++;
      throw new Error('Server returned no content-length header or content-length exceeding request.');
    },
  };
  const archive = new PMTiles(source);
  for (let i = 0; i < 3; i++) {
    await archive.getHeader().then(() => {}, () => {});
  }
  ok('three reads, one network call (rejection cached)', calls, 1);
}

console.log('\n-- the retry, through the real wiring --');
{
  const { pmtilesProtocol } = await loadTiles();
  const style = {
    sources: {
      countries: { type: 'vector', url: 'pmtiles://' + '/what-if-atlas/tiles/countries.pmtiles.gz' },
      borders: { type: 'vector', url: 'pmtiles://' + '/what-if-atlas/tiles/borders.pmtiles.gz' },
      labels: { type: 'geojson', data: '/what-if-atlas/data/labels.json' },
      strokes: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
    },
    layers: [],
  };
  const protocol = pmtilesProtocol(style);

  ok('every pmtiles source registered', !!protocol.get('/what-if-atlas/tiles/countries.pmtiles.gz'), true);
  ok('...including the second one', !!protocol.get('/what-if-atlas/tiles/borders.pmtiles.gz'), true);
  ok('geojson sources ignored', protocol.get('/what-if-atlas/data/labels.json'), undefined);

  const source = protocol.get('/what-if-atlas/tiles/countries.pmtiles.gz').source;

  // The real case: first read gets the whole file, second behaves.
  // Wrapped, because when the retry stops working this is where it shows, and
  // a check script that dies here reports nothing at all.
  let n = 0;
  globalThis.fetch = async () => (++n === 1 ? wholeFile() : partial());
  let bytes = 'threw';
  try { bytes = (await source.getBytes(0, 16384)).data.byteLength; }
  catch (err) { bytes = `threw: ${err.message.slice(0, 60)}`; }
  restore();
  ok('a 200 is retried and the read succeeds', bytes, 16384);
  ok('and it took exactly two requests', n, 2);

  // Give up rather than hammer.
  n = 0;
  globalThis.fetch = async () => { n++; return wholeFile(); };
  let threw = false;
  try { await source.getBytes(0, 16384); } catch { threw = true; }
  restore();
  ok('a persistent failure still throws', threw, true);
  ok('after a bounded number of attempts', n, 3);

  // An aborted read is the normal cost of panning the map; retrying it would
  // turn one pan into a burst of requests nobody is waiting for.
  const ctrl = new AbortController();
  n = 0;
  globalThis.fetch = async () => {
    n++;
    ctrl.abort();
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  };
  try { await source.getBytes(0, 16384, ctrl.signal); } catch { /* expected */ }
  restore();
  ok('an aborted read is not retried', n, 1);

  // A status the server chose. Retrying multiplies a broken deploy by three.
  n = 0;
  globalThis.fetch = async () => { n++; return new Response('nope', { status: 404 }); };
  try { await source.getBytes(0, 16384); } catch { /* expected */ }
  restore();
  ok('a 404 is not retried', n, 1);
}

console.log(failures ? `\n${failures} failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
