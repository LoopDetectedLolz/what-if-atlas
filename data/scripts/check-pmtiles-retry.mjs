/**
 * Does the PMTiles retry actually save an archive, in a real browser?
 *
 *   npm run build && node data/scripts/check-pmtiles-retry.mjs
 *
 * ── What this checks that check-pmtiles-error.mjs does not ──────────────────
 *
 * The sibling check proves the retry's *premise* against the real library: that
 * PMTiles throws that particular message, and that it caches the rejection so
 * one bad answer kills an archive for the life of the page. It does all of that
 * with no browser and no map.
 *
 * This one proves the *consequence*. It starts serve-like-pages.mjs with
 * `--break`, so the first cold range request for two archives is answered `200`
 * with the whole file instead of `206` — the Cloudflare misbehaviour of PLAN.md
 * section 18, which cannot be provoked against the real CDN — and then loads the
 * app and asks the map what it DREW.
 *
 * ⚠️ IT ASKS `queryRenderedFeatures`, NOT `isSourceLoaded`. Measured with the
 * retry disabled: both dead sources report `isSourceLoaded() === true` while
 * drawing nothing at all. A check keyed on source state passes happily over an
 * ocean with no land in it. Only the drawn features tell the truth.
 *
 * ── Why the control matters more than the assertion ─────────────────────────
 *
 * "The map drew countries" is worth nothing on its own — it is also what a
 * server that never misbehaved would produce. So the run is only allowed to
 * pass if the break demonstrably fired AND the page can be seen taking the bad
 * `200` and then the good `206` for each broken archive. That sequence is the
 * retry happening; without it the test proves only that the map works.
 *
 * Validated by breaking the fix: with `ATTEMPTS = 1` in src/map/tiles.ts this
 * reports zero features for both layers and the screenshot is open ocean with
 * place names floating on it.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const PORT = Number(process.env.PORT || 4187);
/** One paintable region archive and one border archive, both drawn at the opening view. */
const BREAK = ['countries', 'borders'];
/** Layers that must have features, and the archive each would die with. */
const LAYERS = { 'country-fill': 'countries', 'country-border': 'borders', 'coast-line': 'borders' };

if (!existsSync(resolve('dist/index.html'))) {
  console.error('dist/ is missing or stale. Run `npm run build` first.');
  process.exit(2);
}

// Playwright is not a dependency of this project: it is large, it is needed by
// nothing else here, and it is already present in the environments that run
// this. Absent, the check has not failed — it has not run, and says so.
let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('playwright is not installed; this check did not run.');
  console.error('It is the only browser-level proof of the retry — do not read this as a pass.');
  process.exit(2);
}

const server = spawn(
  'node',
  ['data/scripts/serve-like-pages.mjs', '--port', String(PORT), '--break', BREAK.join(',')],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

let failure = null;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  // The status of every archive response, in order, so the retry is observed
  // rather than inferred from the end state.
  const seen = [];
  page.on('response', (res) => {
    const m = /([\w-]+)\.pmtiles/.exec(res.url());
    if (m) seen.push({ archive: m[1], status: res.status() });
  });

  await page.goto(`http://127.0.0.1:${PORT}/what-if-atlas/`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__atlasMap, null, { timeout: 30_000 });
  await page.waitForFunction(() => window.__atlasMap.isStyleLoaded(), null, { timeout: 30_000 });
  // Long enough to cover both backoffs (150 ms, then 300 ms) and the tiles that
  // follow the recovered header.
  await page.waitForTimeout(6_000);

  const drawn = await page.evaluate((layers) => {
    const map = window.__atlasMap;
    return Object.fromEntries(
      Object.keys(layers).map((id) => [id, map.queryRenderedFeatures({ layers: [id] }).length]),
    );
  }, LAYERS);

  // ── the control ──────────────────────────────────────────────────────────
  const servedBad = serverLog.match(/IGNORING Range/g)?.length ?? 0;
  if (servedBad !== BREAK.length) {
    failure = `the break fired ${servedBad} times, expected ${BREAK.length}. `
      + 'The bad answer never reached PMTiles, so this run proves nothing.';
  }
  for (const archive of BREAK) {
    if (failure) break;
    const statuses = seen.filter((r) => r.archive === archive).map((r) => r.status);
    const bad = statuses.indexOf(200);
    if (bad === -1) failure = `${archive}: the page never received the bad 200.`;
    else if (!statuses.slice(bad + 1).includes(206)) {
      failure = `${archive}: got the bad 200 but never retried — statuses were ${statuses.join(', ')}.`;
    }
  }

  // ── the assertion ────────────────────────────────────────────────────────
  for (const [layer, archive] of Object.entries(LAYERS)) {
    if (failure) break;
    if (!drawn[layer]) failure = `${layer} drew nothing: ${archive}.pmtiles did not survive the bad answer.`;
  }

  console.log('archive responses:', seen.map((r) => `${r.status} ${r.archive}`).join(', '));
  console.log('features drawn:   ', JSON.stringify(drawn));
  if (!failure && errors.length) {
    failure = `the map recovered but the page logged errors: ${errors.slice(0, 3).join(' | ')}`;
  }
} finally {
  await browser.close();
  server.kill();
}

if (failure) {
  console.error(`\nFAIL: ${failure}`);
  process.exit(1);
}
console.log('\nOK: both archives took a bad 200, retried, and drew features.');
