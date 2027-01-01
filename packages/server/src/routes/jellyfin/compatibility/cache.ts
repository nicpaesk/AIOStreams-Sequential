import { createHash } from 'node:crypto';
import type { MediaInfoRecord, MediaSourceRecord } from '@aiostreams/core';

const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 128;
const MAX_BYTES = 16 * 1024 * 1024;
const entries = new Map<
  string,
  { value: string; expires: number; timer: NodeJS.Timeout }
>();
let bytes = 0;

function discard(key: string) {
  const entry = entries.get(key);
  if (entry) {
    clearTimeout(entry.timer);
    bytes -= entry.value.length * 2;
    entries.delete(key);
  }
}

function read(key: string) {
  const entry = entries.get(key);
  if (!entry) return;
  if (entry.expires > Date.now()) return entry.value;
  discard(key);
}

function save(key: string, value: string) {
  // Budget UTF-16 storage even when the engine can use a narrower string.
  const size = value.length * 2;
  if (size > MAX_BYTES) return;
  discard(key);
  const now = Date.now();
  for (const [oldest, entry] of entries) {
    if (
      entry.expires > now &&
      entries.size < MAX_ENTRIES &&
      bytes + size <= MAX_BYTES
    )
      break;
    discard(oldest);
  }
  // Release private captions on idle servers too.
  const timer = setTimeout(discard, TTL_MS, key).unref();
  entries.set(key, { value, expires: now + TTL_MS, timer });
  bytes += size;
}

/** Call only after authorizing the playback memo. Never retain signed URLs,
 * source headers or the memo itself. A new play always gets its own entries. */
export function repairCache(
  psid: string,
  source: Pick<MediaSourceRecord, 'msid' | 'url' | 'size' | 'videoHash'>,
  subtitleCodec?: string
) {
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        psid,
        source.msid,
        source.url,
        source.size,
        source.videoHash,
      ])
    )
    .digest('hex');
  const captions = id + ':vtt:' + (subtitleCodec ?? '') + ':';
  return {
    probe(size: number): MediaInfoRecord | undefined {
      const value = read(id + ':probe:' + size);
      return value ? JSON.parse(value) : undefined;
    },
    saveProbe(size: number, info: MediaInfoRecord) {
      save(id + ':probe:' + size, JSON.stringify(info));
    },
    captions(ordinal: number) {
      return read(captions + ordinal);
    },
    saveCaptions(ordinal: number, text: string) {
      if (
        text.startsWith('WEBVTT') &&
        text.includes('-->') &&
        Buffer.byteLength(text) <= 4 * 1024 * 1024
      )
        save(captions + ordinal, text);
    },
  };
}
