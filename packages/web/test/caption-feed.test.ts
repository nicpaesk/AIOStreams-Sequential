import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import {
  firstCaptions,
  followCaptions,
  type CaptionFeed,
  type CaptionWindow,
} from '../src/lib/playback/caption-feed';

const line = '00:00:24.000 --> 00:00:27.000\nhello\n\n';
const page = (fromMs: number, toMs: number, text = ''): CaptionWindow => ({
  text: 'WEBVTT\n\n' + text,
  fromMs,
  toMs,
  complete: false,
  durationMs: 7200000,
});
const start = (load: CaptionFeed['load'], initial?: CaptionWindow) => {
  const feed = { load, initial, id: 'mkv:3', label: 'English', ordinal: 0 };
  const cues = vi.fn(),
    failed = vi.fn();
  const follower = followCaptions(feed, cues, failed);
  return { ...follower, cues, failed, feed };
};
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
it('moves the first request when the viewer seeks before any captions arrive', async () => {
  const video = Object.assign(new EventTarget(), { currentTime: 0 });
  const load = vi
    .fn()
    .mockImplementationOnce(
      (_at: number, signal: AbortSignal) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        )
    )
    .mockResolvedValueOnce(page(7100000, 7130000, line));
  const feed = { load, id: 'mkv:2', ordinal: 0, label: 'English' };
  const answer = firstCaptions(
    feed,
    0,
    video as HTMLVideoElement,
    new AbortController().signal
  );
  video.currentTime = 7105;
  video.dispatchEvent(new Event('seeking'));
  expect(await answer).toMatchObject({ fromMs: 7100000 });
  expect(load.mock.calls[0][1].aborted).toBe(true);
  expect(load.mock.calls[1][0]).toBe(7105000);
});
it('keeps quiet windows and deduplicates overlaps including after reselecting', async () => {
  const load = vi
    .fn()
    .mockResolvedValueOnce(page(20000, 60000, line))
    .mockResolvedValueOnce(page(50000, 90000));
  const f = start(load, page(0, 30000, line));
  f.position(5000);
  expect(load).not.toHaveBeenCalled();
  f.position(23000);
  await vi.advanceTimersByTimeAsync(0);
  expect(load.mock.calls[0][0]).toBe(30000);
  expect(f.cues).toHaveBeenCalledTimes(1);
  f.position(54000, true);
  await vi.advanceTimersByTimeAsync(0);
  f.stop();
  const emit = vi.fn();
  const next = followCaptions(f.feed, emit, f.failed);
  next.position(68000);
  next.position(1000, true);
  expect(load).toHaveBeenCalledTimes(2);
  expect(emit.mock.calls[0][0]).toHaveLength(1);
  next.stop();
});
it('aborts obsolete seeks, ignores late completions and stops when the track changes', async () => {
  const answers: ((answer: CaptionWindow) => void)[] = [];
  const load = vi.fn(
    () => new Promise<CaptionWindow>((resolve) => answers.push(resolve))
  );
  const f = start(load);
  f.position(0);
  f.position(7100000, true);
  const calls = load.mock.calls as unknown as Parameters<CaptionFeed['load']>[];
  expect(calls[0][1].aborted).toBe(true);
  expect(calls[1][0]).toBe(7100000);
  answers[0](page(0, 30000, line));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.cues).not.toHaveBeenCalled();
  f.stop();
  expect(calls[1][1].aborted).toBe(true);
  answers[1]({ text: 'WEBVTT\n\n' + line });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.cues).not.toHaveBeenCalled();
});
it('gives a lagging worker time to catch up then reads the index once', async () => {
  const pending = { ...page(0, 0), shared: true };
  const load = vi
    .fn()
    .mockResolvedValueOnce(pending)
    .mockResolvedValueOnce(pending)
    .mockResolvedValueOnce({ text: 'WEBVTT\n\n' + line, complete: true });
  const f = start(load);
  f.position(1000);
  await vi.advanceTimersByTimeAsync(2500);
  f.position(600000, true);
  expect(load.mock.calls.map((c) => c[2])).toEqual([true, true, false]);
  expect(f.cues).toHaveBeenCalledOnce();
  f.stop();
});
it('stops polling at the end even without a last line', async () => {
  const load = vi.fn().mockResolvedValue(page(7175000, 7200000));
  const f = start(load);
  f.position(7199000);
  await vi.advanceTimersByTimeAsync(9000);
  f.position(7199700);
  expect(load).toHaveBeenCalledOnce();
  f.stop();
});
it.each([page(0, 0), page(10000, 30000)])(
  'bounds retries on invalid intervals and reports failure',
  async (part) => {
    const load = vi.fn().mockResolvedValue(part);
    const f = start(load);
    f.position(0);
    await vi.advanceTimersByTimeAsync(9000);
    expect(load).toHaveBeenCalledTimes(3);
    expect(f.failed).toHaveBeenCalledOnce();
  }
);
