import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exoSignals,
  htmlSignals,
  listenForOutputChanges,
  observeNative,
  playingRemotely,
  type PlaybackSignals,
} from '../src/lib/playback/device-verification';
import { hlsStreams, openHls } from '../src/lib/playback/hls';

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: string, data: unknown) => void>(),
}));
vi.mock('hls.js/light', () => ({
  default: class {
    static isSupported = () => true;
    static Events = { ERROR: 'error', BUFFER_CODECS: 'codecs' };
    on(event: string, callback: (event: string, data: unknown) => void) {
      handlers.set(event, callback);
    }
    loadSource() {}
    attachMedia() {}
    destroy() {}
  },
}));

describe('verification on the active player', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps demuxed codecs on the playing element only and clears them on destroy', async () => {
    const video = { canPlayType: () => '' } as unknown as HTMLVideoElement;
    const hls = openHls(video, '/playlist.m3u8', 0, vi.fn());
    await vi.dynamicImportSettled();
    const report = handlers.get('codecs')!;
    report('codecs', { video: { codec: 'avc1.42001f' } });
    expect(hlsStreams(video)?.hasAudio).toBe(false);
    report('codecs', { audio: { codec: 'mp4a.40.2' } });
    expect(hlsStreams(video)).toEqual({
      hasAudio: true,
      audioCodec: 'mp4a.40.2',
      videoCodec: 'avc1.42001f',
    });
    hls!.destroy();
    report('codecs', { audio: { codec: 'ac-3' } });
    expect(hlsStreams(video)).toBeUndefined();
  });

  it('measures displayed frames without retaining output identifiers or assuming audio', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    const video = {
      sinkId: 'private-id',
      videoWidth: 3840,
      videoHeight: 2160,
      getVideoPlaybackQuality: () => ({
        totalVideoFrames: 21,
        droppedVideoFrames: 6,
      }),
    } as unknown as HTMLVideoElement;
    const measured = htmlSignals(video);
    expect(measured).toMatchObject({
      engine: 'html',
      customAudioOutput: true,
      displayHdr: false,
      renderedFrames: 15,
      hasVideo: true,
    });
    expect(measured.hasAudio).toBeUndefined();
    expect(JSON.stringify(measured)).not.toContain('private-id');
    Object.assign(video, { webkitAudioDecodedByteCount: 0 });
    expect(htmlSignals(video, { hasAudio: true }).hasAudio).toBe(false);
  });

  it('uses the decoder clock over an advancing UI estimate on AVPlay', () => {
    const observe = observeNative(true);
    const av: PlaybackSignals = {
      engine: 'avplay',
      positionMs: 1200,
      hasVideo: true,
      hasAudio: true,
    };
    expect(observe(1200, av)).toBe('waiting');
    expect(observe(2400, av)).toBe('waiting');
    expect(observe(2500, { ...av, positionMs: 2200 })).toBe('ready');
  });

  it('requires native clock advancement and the expected streams', () => {
    const check = observeNative(true);
    const av: PlaybackSignals = {
      engine: 'avplay',
      hasVideo: true,
      hasAudio: false,
    };
    expect(check(10000, av)).toBe('waiting');
    expect(check(10000, av)).toBe('waiting');
    expect(check(11000, av)).toBe('waiting');
    expect(check(13100, av)).toBe('failed');
    const movie = observeNative(true);
    movie(10000, av);
    expect(movie(10600, { ...av, hasAudio: true })).toBe('ready');
    const silent = observeNative(false);
    silent(10000, av);
    expect(silent(10600, av)).toBe('ready');
  });

  it('checks actual Media3 frame deltas and keeps input channels distinct from output', () => {
    const media = exoSignals({
      videoMime: 'video/hevc',
      audioMime: 'audio/eac3',
      outputMime: 'audio/raw',
      channels: 6,
      outputChannels: 2,
      colorTransfer: 6,
      hdrTypes: [],
      renderedFrames: 16,
      // Never retain an arbitrary ID from the statistics bridge.
      deviceId: 'ignored',
    });
    expect(media).toMatchObject({
      engine: 'exoplayer',
      videoCodec: 'video/hevc',
      audioCodec: 'audio/eac3',
      outputCodec: 'audio/raw',
      channels: 6,
      outputChannels: 2,
      dynamicRange: 'pq',
      displayHdr: false,
      hasAudio: true,
      hasVideo: true,
    });
    expect(media).not.toHaveProperty('deviceId');
    const check = observeNative(true);
    check(13000, media);
    expect(check(13800, media)).toBe('waiting');
    expect(check(16200, media)).toBe('failed');
    expect(check(16300, { ...media, renderedFrames: 17 })).toBe('ready');
  });

  it('resets after backward seeks, engine changes and frame counter resets', () => {
    const check = observeNative(true);
    const sample: PlaybackSignals = {
      engine: 'webgpu',
      renderedFrames: 200,
      hasAudio: true,
      hasVideo: true,
    };
    check(8000, sample);
    expect(check(2000, sample)).toBe('waiting');
    expect(check(4000, { ...sample, renderedFrames: 2 })).toBe('waiting');
    expect(
      check(6000, { ...sample, engine: 'exoplayer', renderedFrames: 8 })
    ).toBe('waiting');
    expect(
      check(7000, { ...sample, engine: 'exoplayer', renderedFrames: 9 })
    ).toBe('ready');
  });

  it('keeps unknown track and passthrough information inconclusive', () => {
    const check = observeNative(true);
    const mpv: PlaybackSignals = { engine: 'mpv', passthrough: true };
    check(0, mpv);
    expect(check(700, mpv)).toBe('inconclusive');
    expect(
      exoSignals({ renderedFrames: -1, outputChannels: NaN }).renderedFrames
    ).toBeUndefined();
  });

  it('rechecks route changes without enumerating devices and detaches on exit', () => {
    const events = new EventTarget();
    const screen = new EventTarget();
    const devices = new EventTarget();
    const video = Object.assign(new EventTarget(), {
      remote: Object.assign(new EventTarget(), { state: 'disconnected' }),
      webkitCurrentPlaybackTargetIsWireless: false,
    });
    const el = video as unknown as HTMLVideoElement;
    const spy = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: Object.assign(devices, { enumerateDevices: spy }),
    });
    vi.stubGlobal(
      'window',
      Object.assign(events, { matchMedia: () => screen })
    );
    vi.stubGlobal('document', new EventTarget());
    const refresh = vi.fn();
    const close = listenForOutputChanges(el, refresh);
    expect(playingRemotely(el)).toBe(false);
    devices.dispatchEvent(new Event('devicechange'));
    screen.dispatchEvent(new Event('change'));
    video.remote.state = 'connected';
    video.remote.dispatchEvent(new Event('connect'));
    expect(playingRemotely(el)).toBe(true);
    video.remote.state = 'disconnected';
    video.webkitCurrentPlaybackTargetIsWireless = true;
    video.dispatchEvent(
      new Event('webkitcurrentplaybacktargetiswirelesschanged')
    );
    expect(playingRemotely(el)).toBe(true);
    close();
    devices.dispatchEvent(new Event('devicechange'));
    screen.dispatchEvent(new Event('change'));
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(spy).not.toHaveBeenCalled();
  });
});
