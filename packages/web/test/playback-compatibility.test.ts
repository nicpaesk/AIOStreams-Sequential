import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SourceInfo } from '../src/lib/jellyfin/types';
import {
  audioFix,
  equivalentAudio,
  hintFor,
  inspectPlayer,
  missingAudio,
  subtitleKind,
  type Capabilities,
} from '../src/lib/playback/compatibility-policy';

const source = (sound = 'dts') =>
  ({
    Id: 'source',
    aiostreams: {
      compatibility: true,
      mediaInfoQuality: 'probe',
      encode: 'x264',
      audioTags: [sound],
    },
    MediaStreams: [
      {
        Type: 'Video',
        Codec: 'h264',
        BitDepth: 8,
        Width: 3840,
        Height: 2160,
        VideoRange: 'SDR',
      },
      { Type: 'Audio', Codec: sound, Channels: 6 },
    ],
  }) as SourceInfo;
const caps: Capabilities = {
  engine: 'browser',
  hls: true,
  hdr: false,
  codecs: { aac: 'yes', h264: 'yes', dts: 'no', ac3: 'yes', hevc: 'unknown' },
};

describe('device-local playback decisions', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('uses the running player, without touching media or requesting device permissions', async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('document', {
      createElement: () => ({
        canPlayType: (s: string) => (s.includes('mp4a') ? 'probably' : ''),
      }),
    });
    vi.stubGlobal('navigator', {});
    const result = await inspectPlayer(false);
    expect(result.codecs.aac).toBe('yes');
    expect(result.codecs.dts).toBe('unknown');
    expect(audioFix(source(), result)).toBeUndefined();
    vi.stubGlobal('document', undefined);
    expect((await inspectPlayer(true)).engine).toBe('other');
  });
  it('respects native decoding and surround downmixing on an SDR screen', () => {
    const movie = source('ac3');
    const video = movie.MediaStreams![0];
    video.VideoRange = 'HDR';
    video.BitDepth = 10;
    expect(audioFix(movie, caps)).toBeUndefined();
    expect(audioFix(source(), { ...caps, engine: 'other' })).toBeUndefined();
    expect(hintFor(source('ac3'), caps)).toBe('likely');
  });
  it('keeps listing predictions separate from verified track facts', () => {
    const movie = source();
    expect(hintFor(movie, caps)).toBe('audio');
    expect(audioFix(movie, caps)).toBe('dts');
    movie.aiostreams!.mediaInfoQuality = 'filename';
    expect(audioFix(movie, caps)).toBeUndefined();
    movie.aiostreams!.mediaInfoQuality = 'probe';
    movie.MediaStreams!.push({ Type: 'Audio', Codec: 'aac' });
    expect(audioFix(movie, caps)).toBeUndefined();
  });
  it('does not convert on missing browser APIs or a compatible output', () => {
    const video = (v: object) => v as HTMLVideoElement;
    expect(missingAudio(video({}), false)).toBe(false);
    expect(missingAudio(video({ webkitAudioDecodedByteCount: 0 }), false)).toBe(
      true
    );
    expect(
      missingAudio(video({ webkitAudioDecodedByteCount: 100 }), true)
    ).toBe(false);
    expect(missingAudio(video({ mozHasAudio: true }), false)).toBe(false);
    expect(missingAudio(null, true)).toBe(false);
    expect(audioFix(source(), { ...caps, hls: false })).toBeUndefined();
    expect(
      audioFix(source(), {
        ...caps,
        codecs: { ...caps.codecs, dts: 'unknown' },
      })
    ).toBeUndefined();
    const movie = source();
    movie.aiostreams!.compatibility = false;
    expect(audioFix(movie, caps)).toBeUndefined();
  });
  it('never promotes mixed, unknown or explicitly unsupported audio tags to likely', () => {
    const movie = source('ac3');
    movie.aiostreams!.audioTags = ['ac3', 'dts'];
    expect(hintFor(movie, caps)).toBeUndefined();
    movie.aiostreams!.audioTags = ['ac3', 'unknown'];
    expect(hintFor(movie, caps)).toBeUndefined();
  });

  it('prefers one equivalent track while preserving language, role and original audio', () => {
    const first = { Codec: 'dts', Language: 'eng' };
    const aac = { Codec: 'aac', Language: 'eng' };
    expect(equivalentAudio([first, aac], 0)).toBe(1);
    expect(equivalentAudio([first, aac, aac], 0)).toBeUndefined();
    for (const other of [
      { Language: 'fra' },
      { IsOriginal: true },
      { IsHearingImpaired: true },
      { Title: 'Director commentary' },
      { DisplayTitle: 'English AAC Commentary' },
      { DisplayTitle: 'English AAC Audio Description' },
      { DisplayTitle: 'English Dub' },
    ]) {
      expect(equivalentAudio([first, { ...aac, ...other }], 0)).toBeUndefined();
      expect(equivalentAudio([{ ...first, ...other }, aac], 0)).toBeUndefined();
    }
    expect(
      equivalentAudio([{ Codec: 'dts' }, { Codec: 'aac' }], 0)
    ).toBeUndefined();
  });
  it('requires an actual subtitle track and recognises text and pictures', () => {
    expect(subtitleKind('hdmv_pgs_subtitle')).toBe('picture');
    expect(subtitleKind('dvd_subtitle')).toBe('picture');
    expect(subtitleKind('ASS')).toBe('text');
    expect(subtitleKind('SubRip')).toBe('text');
    expect(subtitleKind('hardcoded')).toBeUndefined();
    expect(subtitleKind(undefined)).toBeUndefined();
  });
});
