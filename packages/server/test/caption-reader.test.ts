import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MediaSourceRecord } from '@aiostreams/core';
import { captionsAt } from '../src/routes/jellyfin/compatibility/captions.js';
import { repairCache } from '../src/routes/jellyfin/compatibility/cache.js';

const { open, read, matches } = vi.hoisted(() => ({
  open: vi.fn(),
  read: vi.fn(),
  matches: vi.fn(),
}));
vi.mock('@aiostreams/core', () => ({
  withConversionInput: open,
  matchesPlaybackTracks: matches,
  readCaptionWindow: read,
}));
const source = { msid: 'movie', url: 'example' } as MediaSourceRecord;
const info = {
  duration: 7200,
  tracks: [
    { type: 'video', index: 0, codec: 'h264' },
    { type: 'subtitle', index: 1, codec: 'subrip' },
  ],
};
const cache = repairCache('session', source, 'subrip');
const request = (key: string, at = 0, signal = new AbortController().signal) =>
  captionsAt(
    source,
    key,
    { mode: 'subtitle', subtitle: 0, subtitleCodec: 'subrip', burn: false },
    at,
    cache,
    signal
  );
const page = { fromMs: 0, toMs: 30000, text: 'WEBVTT\n\n', complete: false };

beforeEach(() => {
  vi.useFakeTimers();
  open.mockImplementation((_source, _signal, run) =>
    run('unused', info, { size: 1_000_000_000 })
  );
  read.mockResolvedValue(page);
  matches.mockReturnValue(true);
});
afterEach(() => {
  vi.advanceTimersByTime(80000);
  vi.useRealTimers();
  vi.resetAllMocks();
});
it('reuses the same reader only inside an active play and releases it on idle', async () => {
  const client = new AbortController();
  expect(await request('a', 0, client.signal)).toEqual(page);
  const original = open.mock.calls[0][1] as AbortSignal;
  client.abort();
  vi.advanceTimersByTime(30000);
  expect(await request('a', 40000)).toEqual(page);
  expect(original.aborted).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  await request('b');
  expect(open).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(75000);
  expect(original.aborted).toBe(true);
  await request('a', 90000);
  expect(open).toHaveBeenCalledTimes(3);
});
it('rejects a stale subtitle identity even on an already opened reader', async () => {
  await request('a');
  matches.mockReturnValue(false);
  expect(await request('a', 40000)).toBe('unsupported');
  expect(read).toHaveBeenCalledOnce();
  expect(open.mock.calls[0][1].aborted).toBe(true);
});
it('cancels the old seek and keeps the new one usable', async () => {
  read.mockImplementationOnce(
    (...args) =>
      new Promise((_, reject) => {
        (args.at(-1) as AbortSignal).addEventListener('abort', () =>
          reject(new Error('cancelled'))
        );
      })
  );
  const first = request('a');
  expect(await request('a', 1000000)).toEqual(page);
  expect(await first).toBe('unsupported');
  await request('a', 1040000);
  expect(open).toHaveBeenCalledTimes(2);
  expect(open.mock.calls[0][1].aborted).toBe(true);
  expect(open.mock.calls[1][1].aborted).toBe(false);
});
it('does not retry a large or cancelled movie as a whole-file scan', async () => {
  read.mockRejectedValue(new Error('unknown container'));
  expect(await request('a')).toBe('unsupported');
  open.mockImplementation((_source, _signal, run) =>
    run('unused', info, { size: 24000000 })
  );
  expect(await request('b')).toBe('small');
  expect(await request('c', 0, AbortSignal.abort())).toBe('unsupported');
});
