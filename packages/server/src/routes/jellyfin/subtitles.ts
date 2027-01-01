import { createHash } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import {
  convertSubtitle,
  createLogger,
  externalSubtitleFor,
  readBodyCapped,
  subtitleExtensionOf,
  type SubtitleFormat,
} from '@aiostreams/core';
import { jfOptional, param } from './context.js';
import { ensureMemo, locate, pickSource } from './playback.js';

const logger = createLogger('jellyfin');
const router: Router = Router({ mergeParams: true });

// Store each complete original once. A change from ASS to WebVTT or JSON
// reuses the same download, with no signed URL in cache keys or logs.
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CACHED_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 128;
const MAX_AGE = 3600;
const FETCH_TIMEOUT_MS = 15_000;
const bodies = new Map<
  string,
  { data: Buffer; expires: number; timer: NodeJS.Timeout }
>();
const pending = new Map<
  string,
  {
    controller: AbortController;
    readers: number;
    result: Promise<Buffer | null>;
  }
>();
let cachedBytes = 0;

function discard(key: string) {
  const old = bodies.get(key);
  if (!old) return;
  clearTimeout(old.timer);
  cachedBytes -= old.data.length;
  bodies.delete(key);
}

function remember(key: string, data: Buffer, headers: Headers) {
  const policy = headers.get('cache-control') ?? '';
  if (
    /\b(?:no-store|no-cache|private)\b/i.test(policy) ||
    headers.get('vary') === '*'
  )
    return;
  const age = Number(headers.get('age') ?? 0);
  const limits = Array.from(
    policy.matchAll(/\b(?:s-maxage|max-age)\s*=\s*"?([0-9]+)/gi),
    (m) => Number(m[1])
  );
  const expires = headers.get('expires');
  const now = Date.now();
  const ttl = Math.min(
    (Math.min(MAX_AGE, ...limits) - age) * 1000,
    expires ? Date.parse(expires) - now : Infinity
  );
  if (!Number.isFinite(ttl) || ttl <= 0 || age < 0) return;
  discard(key);
  for (const oldest of bodies.keys()) {
    if (
      bodies.size < MAX_ENTRIES &&
      cachedBytes + data.length <= MAX_CACHED_BYTES
    )
      break;
    discard(oldest);
  }
  bodies.set(key, {
    data,
    expires: now + ttl,
    timer: setTimeout(discard, ttl, key).unref(),
  });
  cachedBytes += data.length;
}

function formatOf(raw: string): SubtitleFormat {
  const f = raw.toLowerCase();
  if (f === 'js' || f === 'json') return 'json';
  if (f === 'srt' || f === 'subrip') return 'srt';
  if (f === 'ass' || f === 'ssa') return 'ass';
  return 'vtt';
}

async function fetchSubtitle(
  key: string,
  url: string,
  signal: AbortSignal
): Promise<Buffer | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
      redirect: 'follow',
    });
    // Never serve or cache a partial response as a complete subtitle file.
    if (res.status !== 200 || res.headers.has('content-range')) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const data = await readBodyCapped(res, MAX_BYTES);
    if (!data.length || signal.aborted) return null;
    remember(key, data, res.headers);
    return data;
  } catch {
    // Network errors may embed upstream URLs and provider credentials.
    if (!signal.aborted) logger.debug('subtitle fetch failed');
    return null;
  }
}

async function subtitleBody(key: string, url: string, res: Response) {
  const cached = bodies.get(key);
  if (cached && cached.expires > Date.now()) return cached.data;
  if (cached) discard(key);
  let request = pending.get(key);
  if (!request) {
    const controller = new AbortController();
    const result = fetchSubtitle(key, url, controller.signal).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    request = { controller, result, readers: 0 };
    pending.set(key, request);
  }
  const shared = request;
  shared.readers++;
  const close = () => {
    if (--shared.readers === 0 && pending.get(key) === shared) {
      pending.delete(key);
      shared.controller.abort();
    }
  };
  res.once('close', close);
  try {
    return await shared.result;
  } finally {
    res.off('close', close);
  }
}

async function subtitleHandler(req: Request, res: Response) {
  // Clients and shared intermediaries must not cache private play URLs.
  res.setHeader('Cache-Control', 'private, no-store');
  const msid = param(req, 'mediaSourceId').replace(/-/g, '').toLowerCase();
  const loc = await locate(req, param(req, 'itemId'), {
    hintMsid: msid,
    bySession: true,
  });
  if (!loc) {
    res.status(404).end();
    return;
  }
  const memo = await ensureMemo(loc);
  if (!memo) {
    res.status(404).end();
    return;
  }
  const source = pickSource(memo, loc.requestedMsid);
  const track = source
    ? externalSubtitleFor(source, Number(param(req, 'index')))
    : undefined;
  if (!track) {
    res.status(404).end();
    return;
  }
  if (res.destroyed) return;
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        loc.ctx.scope(),
        loc.ctx.profile.id,
        memo.psid,
        msid,
        track.url,
      ])
    )
    .digest('hex');
  const body = await subtitleBody(key, track.url, res);
  if (res.destroyed) return;
  if (!body) {
    res.status(502).end();
    return;
  }
  const converted = convertSubtitle(
    body.toString('utf8'),
    subtitleExtensionOf(track.url),
    formatOf(param(req, 'format'))
  );
  res.setHeader('Content-Type', converted.contentType);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send(converted.body);
}

router.get(
  [
    '/Videos/:itemId/:mediaSourceId/Subtitles/:index/Stream.:format',
    '/Videos/:itemId/:mediaSourceId/Subtitles/:index/:start/Stream.:format',
  ],
  jfOptional(subtitleHandler)
);

export default router;
