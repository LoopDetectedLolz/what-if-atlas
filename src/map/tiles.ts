/**
 * The PMTiles protocol, with a retry in front of it.
 *
 * ── The bug this exists for ────────────────────────────────────────────────
 *
 * ⚠️ CLOUDFLARE SOMETIMES ANSWERS A RANGE REQUEST WITH `200` AND THE WHOLE
 * FILE, AND PMTILES TREATS THAT AS FATAL AND PERMANENT.
 *
 * Caught on the live site with the network panel, on an ordinary first load:
 *
 *   tiles/countries.pmtiles.gz   -> 206
 *   tiles/provinces.pmtiles.gz   -> 206
 *   tiles/urban.pmtiles.gz       -> 200   [FAILED: net::ERR_ABORTED]
 *   tiles/borders.pmtiles.gz     -> 200   [FAILED: net::ERR_ABORTED]
 *   tiles/subborders.pmtiles.gz  -> 206
 *
 * All five are the same request shape — `bytes=0-16383`, fired at the same
 * instant, one per archive, the header read every archive begins with. Two
 * came back `200`. `curl` never reproduces it, nor does re-running the same
 * fetch from the page once the edge is warm: every attempt there is `206`,
 * `cf-cache-status: HIT`. It happens on the first, cold, concurrent read.
 *
 * PMTiles' own FetchSource then does this (pmtiles 4.5.0, `FetchSource.getBytes`):
 *
 *     const u = h.headers.get("Content-Length");
 *     if (h.status === 200 && (!u || +u > t))
 *       throw a && a.abort(), new Error("Server returned no content-length …");
 *
 * — which is why the failures show as `ERR_ABORTED`: it aborts its own request
 * before reading the body. That is also why a failed read costs ~300 bytes and
 * shows `encodedBodySize: 0`, and why it is invisible in a size-based look at
 * the timeline.
 *
 * ⚠️ AND IT NEVER TRIES AGAIN. `SharedPromiseCache.getHeader` stores the
 * in-flight promise under the archive's url and only ever calls the network on
 * a cache miss, so a REJECTED promise is cached too. Measured against the real
 * library: three `getHeader` calls after one failing read produce three throws
 * and exactly **one** underlying `getBytes`. An archive whose header read loses
 * this race is therefore dead for the life of the page — no borders, or no
 * cities, or no countries at all, depending on which one it was.
 *
 * So this is not the cosmetic console noise it looks like.
 *
 * ── The fix ────────────────────────────────────────────────────────────────
 *
 * Retry the read. The failing request is a 16 KB range request that succeeds
 * on a second attempt, so the cheapest correct thing is to not let the first
 * failure escape to the layer that caches it. Wrapping `getBytes` covers the
 * header, the directories and the tile data alike, because they all go through
 * it.
 *
 * Fixing it here rather than in `public/sw.js` is deliberate: the service
 * worker could synthesise a `206` by slicing the `200`, but that means reading
 * a body which for `provinces.pmtiles.gz` is 24 MB, to serve 16 KB of it.
 */

import {
  EtagMismatch,
  FetchSource,
  PMTiles,
  Protocol,
  type RangeResponse,
  type Source,
} from 'pmtiles';
import type { StyleSpecification } from 'maplibre-gl';

/** Including the first. Three 16 KB reads is a rounding error; a dead archive is not. */
const ATTEMPTS = 3;
/** Multiplied by the attempt number, so: 150 ms, then 300 ms. */
const BACKOFF_MS = 150;

const PROTOCOL = 'pmtiles://';

/**
 * Is this worth another go?
 *
 * Deliberately narrow. The failure being fixed is transient by nature — the
 * same url answers correctly moments later — and most other failures are not.
 */
function worthRetrying(err: unknown): boolean {
  // PMTiles re-reads on its own when the archive changed under it, and doing
  // it here as well would just race with that.
  if (err instanceof EtagMismatch) return false;
  if (!(err instanceof Error)) return false;

  // A status the server chose to send. A 404 for an archive that is not there
  // will not improve, and retrying would multiply the requests of an already
  // broken deploy by three.
  if (err.message.startsWith('Bad response code:')) return false;

  // ⚠️ MATCHED ON THE MESSAGE, because PMTiles throws a bare Error here with
  // nothing else to key on. `npm run build` is not what catches this drifting:
  // the check in data/scripts/check-pmtiles-error.mjs is, by provoking the
  // real thing out of the real library.
  if (err.message.includes('content-length exceeding request')) return true;

  // A connection that failed outright — the tablet's wifi dropping for a
  // moment, which is the normal way this app is used.
  return err.name === 'TypeError';
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A Source that does not let one bad response become a permanent one. */
class RetryingSource implements Source {
  constructor(private readonly inner: Source) {}

  getKey(): string {
    return this.inner.getKey();
  }

  async getBytes(
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.inner.getBytes(offset, length, signal, etag);
      } catch (err) {
        // MapLibre aborts tile reads constantly as the map moves, and every
        // one of those lands here. Retrying them would be wrong twice over:
        // the caller has already lost interest, and it would turn a pan into
        // a burst of requests for tiles nobody is waiting for any more.
        if (signal?.aborted) throw err;
        if (attempt >= ATTEMPTS || !worthRetrying(err)) throw err;
        await sleep(BACKOFF_MS * attempt);
      }
    }
  }
}

/**
 * Build the protocol, with every archive the style names registered up front.
 *
 * ⚠️ THE LIST COMES FROM THE STYLE, NOT FROM A LIST KEPT HERE. `Protocol.tilev4`
 * falls back to `new PMTiles(url)` — a plain FetchSource, no retry — for any
 * url it has not been given, and it does so silently. A hand-maintained list
 * would therefore not fail when an archive was added to the style; it would
 * quietly leave that one archive unprotected, which is precisely the bug this
 * file exists to prevent, reintroduced by omission.
 *
 * The caller still does `maplibregl.addProtocol`, so that registering the
 * handler stays visible where the map is set up.
 */
export function pmtilesProtocol(style: StyleSpecification): Protocol {
  const protocol = new Protocol();
  for (const url of archiveUrls(style)) {
    protocol.add(new PMTiles(new RetryingSource(new FetchSource(url))));
  }
  return protocol;
}

/**
 * Every `pmtiles://` archive a style refers to, as PMTiles keys them.
 *
 * `Protocol` strips the scheme and uses the rest as the map key, and
 * `FetchSource.getKey()` returns the url it was built with — so the two only
 * meet if what is registered is the style's url with the scheme removed and
 * nothing else done to it.
 */
function archiveUrls(style: StyleSpecification): string[] {
  const urls = new Set<string>();
  for (const source of Object.values(style.sources ?? {})) {
    const url = (source as { url?: string }).url;
    if (typeof url === 'string' && url.startsWith(PROTOCOL)) {
      urls.add(url.slice(PROTOCOL.length));
    }
  }
  return [...urls];
}
