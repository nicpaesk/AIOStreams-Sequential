import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaInfoRecord } from '@aiostreams/core';

const info: MediaInfoRecord = {
  duration: 90,
  chapters: false,
  tracks: [
    { index: 0, type: 'video', codec: 'h264' },
    { index: 1, type: 'audio', codec: 'ac3' },
  ],
};
const disconnected = new AbortController().signal;
const fix = { mode: 'audio', automatic: 'ac3' } as const;

// Only allocating a session here. No child is started until the player
// requests a valid segment.
describe('playback session lifetime', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('does not open files when the operator has disabled conversions', async () => {
    vi.stubEnv('COMPATIBILITY_FFMPEG', '');
    const { begin } =
      await import('../src/routes/jellyfin/compatibility/session.js');
    const open = vi.fn();
    expect(await begin('user', fix, open, disconnected)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it('caps concurrent jobs and releases the reader on stop, cancellation and timeout', async () => {
    vi.stubEnv('COMPATIBILITY_FFMPEG', 'ffmpeg');
    vi.useFakeTimers();
    const { begin, sessionFor } =
      await import('../src/routes/jellyfin/compatibility/session.js');
    const signals: AbortSignal[] = [];
    const start = () =>
      begin(
        'user',
        fix,
        async (signal, run) => {
          signals.push(signal);
          await run('http://127.0.0.1/only-this-source', info);
        },
        disconnected
      );
    const a = await start(),
      b = await start();
    if (!a || !b || !('id' in a) || !('id' in b))
      throw new Error('sessions unavailable');
    expect(a.id).not.toBe(b.id);
    expect(await start()).toBeUndefined();
    expect(signals).toHaveLength(2);
    const job = sessionFor(a.id)!;
    expect(job.manifest).not.toContain('only-this-source');
    expect(await job.segment(-1)).toBeUndefined();
    expect(await job.segment(15)).toBeUndefined();
    job.stop();
    expect(signals[0].aborted).toBe(true);
    expect(sessionFor(a.id)).toBeUndefined();
    const cancel = new AbortController();
    const opening = begin(
      'user',
      fix,
      async (signal) => {
        signals.push(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve())
        );
      },
      cancel.signal
    );
    cancel.abort();
    expect(await opening).toBeUndefined();
    expect(signals[2].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(121000);
    expect(sessionFor(b.id)).toBeUndefined();
    expect(signals[1].aborted).toBe(true);
  });
});
