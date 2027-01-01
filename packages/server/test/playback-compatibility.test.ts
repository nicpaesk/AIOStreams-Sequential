import { describe, expect, it } from 'vitest';
import type { MediaInfoRecord } from '@aiostreams/core';
import {
  cutsFor,
  hlsArgs,
  planFor,
  playlist,
  readFix,
  segmentCount,
} from '../src/routes/jellyfin/compatibility/plan.js';

const movie = (): MediaInfoRecord => ({
  duration: 61,
  chapters: false,
  tracks: [
    {
      index: 0,
      type: 'video',
      codec: 'h264',
      bitDepth: 8,
      width: 3840,
      height: 2160,
    },
    { index: 2, type: 'audio', codec: 'dts', channels: 6 },
    { index: 3, type: 'subtitle', codec: 'subrip' },
    { index: 5, type: 'subtitle', codec: 'hdmv_pgs_subtitle' },
  ],
});

describe('compatibility conversion', () => {
  it('only accepts specific operations and track ordinals', () => {
    expect(readFix({ mode: '720p', bitrate: 2500 })).toBeUndefined();
    expect(readFix({ mode: 'audio', audio: -1 })).toBeUndefined();
    expect(readFix({ mode: 'subtitle', subtitle: '-vf' })).toBeUndefined();
    expect(readFix({ mode: 'subtitle' })).toBeUndefined();
    expect(readFix({ mode: 'video', automatic: 'dts' })).toBeUndefined();
    expect(readFix({ mode: 'audio', automatic: 'aac' })).toBeUndefined();
    expect(readFix({ mode: 'remux', url: 'file:///tmp/x' })).not.toHaveProperty(
      'url'
    );
    expect(planFor(movie(), { mode: 'audio', audio: 4 })).toBeUndefined();
  });
  it('rechecks the probe and preserves video with an audio-only repair', () => {
    const info = movie();
    const fix = { mode: 'audio', automatic: 'dts' } as const;
    const plan = planFor(info, fix)!;
    expect(plan).toMatchObject({
      audio: 2,
      stereo: true,
      encode: false,
      toneMap: false,
    });
    const args = hlsArgs('http://127.0.0.1/source', plan, 0).join(' ');
    expect(args).toContain('-c:v copy');
    expect(args).toContain('-c:a aac -ac 2');
    expect(args).not.toContain('-vf');
    expect(planFor(info, { ...fix, automatic: 'ac3' })).toBeUndefined();
    info.tracks.push({ type: 'audio', index: 9, codec: 'aac', default: true });
    expect(planFor(info, fix)).toBeUndefined();
    expect(planFor(info, { mode: 'remux' })).toMatchObject({
      audio: 9,
      encode: false,
      stereo: false,
    });
    expect(planFor(info, { mode: 'audio', audio: 0 })?.audio).toBe(2);
  });
  it('requires a real HDR transfer and rejects unsupported Dolby Vision', () => {
    const info = movie();
    expect(planFor(info, { mode: 'colours' })).toBeUndefined();
    Object.assign(info.tracks[0], {
      codec: 'hevc',
      bitDepth: 10,
      colorTransfer: 'smpte2084',
    });
    info.tracks[1].codec = 'aac';
    expect(planFor(info, { mode: 'colours' })).toBeUndefined();
    Object.assign(info.tracks[0], {
      colorPrimaries: 'bt2020',
      colorSpace: 'bt2020nc',
    });
    expect(planFor(info, { mode: 'video' })).toBeUndefined();
    expect(
      planFor(info, { mode: 'subtitle', subtitle: 1, burn: true })
    ).toBeUndefined();
    expect(
      planFor(info, {
        mode: 'subtitle',
        subtitle: 1,
        burn: true,
        allowToneMap: true,
      })?.toneMap
    ).toBe(true);
    const plan = planFor(info, { mode: 'colours' })!;
    expect(plan.toneMap).toBe(true);
    const args = hlsArgs('http://127.0.0.1/source', plan, 0).join(' ');
    expect(args).toContain('tonemap=');
    expect(args).toContain('-c:a copy');
    expect(args).not.toMatch(/ -s | -b:v | -maxrate |(?:^|[, ])scale=/);
    expect(planFor(info, { mode: 'audio' })).toBeUndefined();
    Object.assign(info.tracks[0], { dvProfile: 5 });
    expect(planFor(info, { mode: 'colours' })).toBeUndefined();
    expect(planFor(info, { mode: 'video' })).toBeUndefined();
  });
  it('only burns explicitly selected image subtitles', () => {
    const info = movie();
    expect(
      planFor(info, { mode: 'subtitle', subtitle: 0, burn: false })
    ).toMatchObject({
      text: 3,
      encode: false,
    });
    expect(planFor(info, { mode: 'subtitle', subtitle: 1 })).toBeUndefined();
    expect(
      planFor(info, { mode: 'subtitle', subtitle: 1, burn: false })
    ).toBeUndefined();
    expect(
      planFor(info, { mode: 'subtitle', subtitle: 0, burn: true })
    ).toBeUndefined();
    info.tracks[1].codec = 'aac';
    const plan = planFor(info, { mode: 'subtitle', subtitle: 1, burn: true })!;
    expect(plan).toMatchObject({ picture: 5, encode: true, stereo: false });
    expect(hlsArgs('input', plan, 0).join(' ')).toContain(
      '[0:5]scale=3840:2160:flags=bilinear[sub];[base][sub]overlay'
    );
    expect(planFor(info, { mode: 'subtitle', subtitle: 2 })).toBeUndefined();
    expect(planFor(info, { mode: 'audio' })?.picture).toBeUndefined();
  });
  it('supports seeking without a quality ladder or a phantom last segment', () => {
    expect(playlist(61)).toContain('#EXTINF:1.0000,\n10.ts\n#EXT-X-ENDLIST');
    expect(playlist(61)).not.toContain('STREAM-INF');
    expect(segmentCount(48.005)).toBe(8);
    expect(
      planFor({ ...movie(), duration: Infinity }, { mode: 'video' })
    ).toBeUndefined();
    const args = hlsArgs(
      'local',
      planFor(movie(), { mode: 'video', stereo: true })!,
      4
    ).join(' ');
    expect(args).toContain('-ss 24');
    expect(args).toContain('-segment_start_number 4');
  });

  it('keeps a copied AVC track on its own sync sample grid and ignores a late subtitle', () => {
    const info = movie();
    info.tracks[0].duration = 48;
    const plan = planFor(info, { mode: 'audio' })!;
    const cuts = cutsFor(
      plan.duration,
      [0.005, 10.005, 20.005, 30.005, 40.005]
    );
    expect(cuts).toEqual([0, 10, 20, 30, 40, 48]);
    const manifest = playlist(plan.duration, cuts);
    expect(manifest).toContain('#EXT-X-TARGETDURATION:10');
    expect(manifest).toContain('#EXTINF:8.0000,\n4.ts\n#EXT-X-ENDLIST');
    const args = hlsArgs('input', plan, 2, cuts).join(' ');
    expect(args).toContain('-segment_times 10.0000,20.0000');
    expect(args).not.toMatch(/copyinkf|split_by_time/);
    expect(() => cutsFor(48, [0])).toThrow();
    expect(() => cutsFor(48, [0, 20, 10])).toThrow();
  });
  it('validates requested codecs and preserves only compatible audio', () => {
    const info = movie();
    const body = {
      mode: 'subtitle',
      subtitle: 1,
      burn: true,
      audio: 0,
      audioCodec: 'dts',
      subtitleCodec: 'hdmv_pgs_subtitle',
      allowToneMap: false,
      stereo: true,
    };
    expect(readFix(body)).toMatchObject(body);
    expect(readFix({ ...body, burn: undefined })).toBeUndefined();
    expect(readFix({ ...body, allowToneMap: 'false' })).toBeUndefined();
    expect(readFix({ ...body, audioCodec: 'dts -map' })).toBeUndefined();
    const fix = readFix(body)!;
    expect(planFor(info, fix)).toMatchObject({ picture: 5, stereo: true });
    expect(planFor(info, { ...fix, audioCodec: 'aac' })).toBeUndefined();
    expect(planFor(info, { ...fix, subtitleCodec: 'subrip' })).toBeUndefined();
    expect(planFor(info, { mode: 'remux' })).toBeUndefined();
    expect(planFor(info, { mode: 'video' })).toBeUndefined();
    Object.assign(info.tracks[1], { codec: 'aac', profile: 'ELD' });
    expect(planFor(info, { mode: 'remux' })).toBeUndefined();
    info.tracks[1].profile = 'LC';
    expect(planFor(info, { mode: 'remux' })).toMatchObject({
      channels: 6,
      stereo: false,
    });
    info.tracks[0].codec = 'hevc';
    expect(planFor(info, { mode: 'remux' })).toBeUndefined();
    expect(planFor(info, { mode: 'video' })).toMatchObject({ encode: true });
  });
});
