import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  observePlayback,
  verifyRepair,
} from '../src/lib/playback/verify-repair';

function media() {
  const values = {
    currentTime: 0,
    webkitAudioDecodedByteCount: 0 as number | undefined,
    readyState: 4,
    videoWidth: 1920,
    videoHeight: 1080,
    frames: 3,
    dropped: 0,
    getVideoPlaybackQuality() {
      return {
        totalVideoFrames: this.frames,
        droppedVideoFrames: this.dropped,
      };
    },
    muted: false,
    playsInline: false,
    style: {},
    onloadedmetadata: null as (() => void) | null,
    onplaying: null as (() => void) | null,
    onerror: null as (() => void) | null,
    canPlayType: () => 'probably',
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    load: vi.fn(),
    remove: vi.fn(),
  };
  return values;
}

describe('receiving player preflight', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setup() {
    vi.useFakeTimers();
    const video = media();
    vi.stubGlobal('document', {
      createElement: () => video,
      body: { append: vi.fn() },
    });
    const abort = new AbortController();
    const result = verifyRepair('/index.m3u8', 12_000, true, abort.signal);
    return { video, abort, result };
  }

  it('uses a silent, inline player and requires both decoders to advance at the requested position', async () => {
    const { video, result } = setup();
    expect(video.muted && video.playsInline).toBe(true);
    video.onloadedmetadata!();
    expect(video.currentTime).toBe(12);
    video.onplaying!();
    video.currentTime = 12.5;
    video.frames++;
    vi.advanceTimersByTime(600);
    expect(video.remove).not.toHaveBeenCalled();
    video.webkitAudioDecodedByteCount = 2048;
    vi.advanceTimersByTime(100);
    await expect(result).resolves.toBeUndefined();
    expect(video.pause).toHaveBeenCalledOnce();
    expect(video.remove).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects advancing video with a listed audio track but no new audio bytes', async () => {
    const { video, result } = setup();
    Object.assign(video, {
      audioTracks: [{ enabled: true }],
      webkitAudioDecodedByteCount: 100,
    });
    video.onloadedmetadata!();
    video.onplaying!();
    video.currentTime += 2;
    video.frames++;
    vi.advanceTimersByTime(100);
    await expect(result).rejects.toThrow();
    expect(video.remove).toHaveBeenCalledOnce();
  });

  it('does not count dropped frames, missing tracks or a stalled clock', () => {
    const video = media();
    video.webkitAudioDecodedByteCount = undefined;
    const observe = observePlayback(video as unknown as HTMLVideoElement, true);
    expect(observe(true)).toBe('waiting');
    video.currentTime = 3;
    video.frames++;
    video.dropped++;
    expect(observe(true)).toBe('failed');
    video.frames++;
    expect(observe(false)).toBe('failed');
    expect(observe(true)).toBe('ready');
  });

  it('requires decoded bytes for automatic switching even if the player reports an enabled track', () => {
    const video = media();
    Object.assign(video, {
      webkitAudioDecodedByteCount: undefined,
      mozHasAudio: true,
      audioTracks: [{ enabled: true }],
    });
    const observe = observePlayback(
      video as unknown as HTMLVideoElement,
      true,
      true
    );
    video.currentTime = 2.5;
    video.frames++;
    expect(observe(true)).toBe('failed');
  });

  it('allows a verified video-only source to play without an audio track', () => {
    const video = media();
    const observe = observePlayback(
      video as unknown as HTMLVideoElement,
      false
    );
    video.currentTime = 0.5;
    video.frames++;
    expect(observe(false)).toBe('ready');
  });

  it.each(['abort', 'timeout', 'error', 'wrong seek'])(
    'cleans up after %s',
    async (failure) => {
      const { video, abort, result } = setup();
      if (failure === 'abort') abort.abort();
      if (failure === 'timeout') vi.advanceTimersByTime(15_000);
      if (failure === 'error') video.onerror!();
      if (failure === 'wrong seek') video.onplaying!();
      await expect(result).rejects.toThrow();
      expect(video.remove).toHaveBeenCalledOnce();
      expect(video.removeAttribute).toHaveBeenCalledWith('src');
      expect(vi.getTimerCount()).toBe(0);
    }
  );
});
