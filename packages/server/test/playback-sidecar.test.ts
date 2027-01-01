import { describe, it, expect } from 'vitest';
import {
  planFor,
  readFix,
  hlsArgs,
} from '../src/routes/jellyfin/compatibility/plan.js';
import { Sidecar } from '../src/routes/jellyfin/compatibility/sidecar.js';
import type { MediaInfoRecord } from '@aiostreams/core';

const info: MediaInfoRecord = {
  chapters: false,
  duration: 120,
  tracks: [
    { index: 0, type: 'video', codec: 'h264' },
    { index: 1, type: 'audio', codec: 'ac3' },
    { index: 3, type: 'subtitle', codec: 'hdmv_pgs_subtitle' },
    { index: 5, type: 'subtitle', codec: 'subrip' },
  ],
};
const request = { mode: 'audio', sidecar: 1, sidecarCodec: 'subrip' } as const;
const first = '1\n00:00:03,000 --> 00:00:14,000\nOpening\n\n';
const second = '2\n00:00:30,000 --> 00:00:32,000\nLine one\nLine two\n\n';

describe('shared text subtitle output', () => {
  it('maps a matching text track by the index from the probe, preserving copy mode', () => {
    const fix = readFix(request)!;
    const plan = planFor(info, fix)!;
    expect(plan).toMatchObject({
      sidecar: { ordinal: 1, index: 5 },
      encode: false,
    });
    expect(hlsArgs('input', plan, 1).join(' ')).toContain('-map 0:5 -c:s srt');
    expect(
      planFor(info, { ...fix, sidecar: 0, sidecarCodec: 'hdmv_pgs_subtitle' })
        ?.sidecar
    ).toBeUndefined();
    expect(
      planFor(info, { ...fix, sidecarCodec: 'ass' })?.sidecar
    ).toBeUndefined();
    expect(planFor(info, { ...fix, sidecar: 2 })?.sidecar).toBeUndefined();
    expect(readFix({ ...request, sidecarCodec: undefined })).toBeUndefined();
    expect(readFix({ ...request, sidecar: -1 })).toBeUndefined();
    expect(
      readFix({ ...request, mode: 'subtitle', subtitle: 1, burn: false })
    ).toBeUndefined();
  });

  it('includes cues crossing window boundaries and returns no unprocessed media as complete', () => {
    const track = new Sidecar(0, 40_000);
    for (const byte of (first + second).replace(/\n/g, '\r\n'))
      track.push(byte);
    expect(track.window(10000, 30000, 20000)).toEqual({
      fromMs: 10000,
      toMs: 20000,
      durationMs: 40000,
      complete: false,
      text: 'WEBVTT\n\n00:00:03.000 --> 00:00:14.000\nOpening\n\n',
    });
    expect(track.window(25000, 34000, 20000)).toEqual({
      fromMs: 25000,
      toMs: 25000,
      durationMs: 40000,
      complete: false,
      text: 'WEBVTT\n\n',
    });
    track.finish();
    const complete = track.window(25000, 34000, 20000)!;
    expect(complete).toMatchObject({ fromMs: 0, toMs: 40000, complete: true });
    expect(complete.text).toContain('Line one\nLine two');
    expect(complete.text).toContain('Opening');
  });

  it('keeps an EOF after a seek separate from a complete track', () => {
    const track = new Sidecar(23000, 40000);
    track.push(second);
    track.finish();
    expect(track.window(0, 18000, 0)).toBeUndefined();
    expect(track.window(0, 40000, 0)).toMatchObject({
      fromMs: 23000,
      toMs: 40000,
      complete: false,
    });
    expect(track.window(32000, 36000, 0)?.text).toBe('WEBVTT\n\n');
  });

  it('discards truncated, missing, oversized or malformed output', () => {
    for (const text of [
      '',
      first + '2\n00:00',
      'x'.repeat(4 * 1024 * 1024 + 1),
      'wrong\n\n',
      first.replace('14,000', '01,000'),
    ]) {
      const track = new Sidecar(0, 40000);
      track.push(text);
      track.finish();
      expect(track.window(0, 40000, 0)).toBeUndefined();
    }
  });
});
