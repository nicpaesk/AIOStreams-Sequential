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
const fix = { mode: 'video', stereo: true } as const;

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

  it('only admits a replacement for the same owner and play, and a separate text extraction', async () => {
    vi.stubEnv('COMPATIBILITY_FFMPEG', 'ffmpeg');
    const { begin, sessionFor } =
      await import('../src/routes/jellyfin/compatibility/session.js');
    const open: Parameters<typeof begin>[2] = async (_, run) =>
      run('http://127.0.0.1/only-this-source', info);
    const start = (owner = 'user', playKey = 'p', replace?: string) =>
      begin(owner, fix, open, disconnected, { replace, playKey });
    const first = await start(),
      second = await start();
    if (!first || !second || !('id' in first) || !('id' in second))
      throw new Error('sessions unavailable');
    expect(first.hasAudio).toBe(true);
    expect(await start('user', 'other', first.id)).toBeUndefined();
    expect(await start('other', 'p', first.id)).toBeUndefined();
    const onFailure = vi.fn();
    await begin(
      'user',
      { mode: 'subtitle', subtitle: 0, burn: false },
      open,
      disconnected,
      { onFailure }
    );
    expect(onFailure).toHaveBeenCalledWith('unsupported');
    const replacement = await start('user', 'p', first.id);
    if (!replacement || !('id' in replacement))
      throw new Error('replacement unavailable');
    expect(await start('user', 'p', first.id)).toBeUndefined();
    expect(sessionFor(first.id)).toBeDefined();
    const job = sessionFor(replacement.id)!;
    expect(await job.prepare(0, AbortSignal.abort())).toBe(false);
    expect(sessionFor(replacement.id)).toBeUndefined();
    sessionFor(first.id)?.stop();
    sessionFor(second.id)?.stop();
  });
});
