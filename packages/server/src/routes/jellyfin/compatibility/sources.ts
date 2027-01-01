import { createHash, randomBytes } from 'node:crypto';
import type { MediaSourceRecord, PlaybackMemo } from '@aiostreams/core';

interface Selection {
  owner: string;
  item: string;
  memo: PlaybackMemo;
  expires: number;
}

// A refresh or a second device can replace the profile's latest playback memo.
// Retain just the selected version. A key alone never authorizes a repair.
const selections = new Map<string, Selection>();
const ttl = 4 * 60 * 60 * 1000;
const identity = (token: string, scope: string) =>
  createHash('sha256')
    .update(JSON.stringify([token, scope]))
    .digest('hex');
const normalize = (id: string) => id.replace(/-/g, '').toLowerCase();

export function rememberSelection(
  token: string,
  scope: string,
  itemId: string,
  memo: PlaybackMemo,
  source: MediaSourceRecord
) {
  const now = Date.now();
  for (const [key, s] of selections) {
    if (s.expires > now && selections.size < 512) break;
    selections.delete(key);
  }
  const key = randomBytes(16).toString('hex');
  selections.set(key, {
    owner: identity(token, scope),
    item: normalize(itemId),
    memo: { ...memo, sources: [structuredClone(source)], addonSubtitles: [] },
    expires: now + ttl,
  });
  return key;
}

export function selectionFor(
  token: string,
  scope: string,
  itemId: string,
  msid: unknown,
  key: unknown
) {
  if (typeof key !== 'string' || typeof msid !== 'string') return;
  const s = selections.get(key);
  if (
    !s ||
    s.expires <= Date.now() ||
    s.owner !== identity(token, scope) ||
    s.item !== normalize(itemId) ||
    normalize(s.memo.sources[0].msid) !== normalize(msid)
  )
    return;
  return {
    memo: s.memo,
    source: s.memo.sources[0],
    playKey: key,
    renew() {
      if (selections.get(key) !== s || s.expires <= Date.now()) return;
      selections.delete(key);
      s.expires = Date.now() + ttl;
      selections.set(key, s);
    },
  };
}

/** Only HLS readers get a narrowly scoped exception to the usual token check. */
export function isRepairMediaRead(method: string | undefined, path: string) {
  return (
    (method === 'GET' || method === 'HEAD') &&
    /^\/videos\/compatibility\/[a-f0-9]{64}\/(?:index\.m3u8|(?:0|[1-9]\d{0,4})\.ts)$/i.test(
      path
    )
  );
}
