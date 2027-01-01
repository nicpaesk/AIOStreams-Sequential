import { execFile, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MediaInfoRecord } from '@aiostreams/core';
import { withLoopbackUrl } from '../../core/src/media-info/loopback.js';
import type { Fix } from '../src/routes/jellyfin/compatibility/plan.js';

const execute = promisify(execFile);
const available =
  spawnSync('ffmpeg', ['-encoders'], { encoding: 'utf8' }).stdout?.includes(
    'libx264'
  ) && spawnSync('ffprobe', ['-version']).status === 0;

// No external fixtures. Run real seek, packet and cancellation checks when
// the optional tools are available. The pure planner tests always run.
describe.skipIf(!available)('FFmpeg compatibility output', () => {
  let dir: string;
  beforeAll(async () => {
    vi.stubEnv('COMPATIBILITY_FFMPEG', 'ffmpeg');
    dir = await mkdtemp(join(tmpdir(), 'aio-seek-'));
    const args = ['-nostdin', '-v', 'error'];
    await execute('ffmpeg', [
      ...args,
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=128x72:rate=12',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '48',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-g',
      '120',
      '-sc_threshold',
      '0',
      '-bf',
      '2',
      '-c:a',
      'aac',
      join(dir, 'movie.mp4'),
    ]);
    await writeFile(
      join(dir, 'lines.srt'),
      [
        '1\n00:00:01,000 --> 00:00:04,000\nOpening',
        '2\n00:00:23,000 --> 00:00:26,000\nAfter seek',
        '3\n00:00:46,000 --> 00:00:47,000\nFin',
      ].join('\n\n') + '\n'
    );
    await execute('ffmpeg', [
      ...args,
      '-i',
      join(dir, 'movie.mp4'),
      '-i',
      join(dir, 'lines.srt'),
      '-map',
      '0:v',
      '-map',
      '0:a',
      '-map',
      '1:s',
      '-c',
      'copy',
      join(dir, 'movie.mkv'),
    ]);
  }, 20_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function create(extension: string, fix: Fix, channels = 1) {
    const { begin, sessionFor } =
      await import('../src/routes/jellyfin/compatibility/session.js');
    const file = join(dir, 'movie.' + extension);
    const { size } = await stat(file);
    const info: MediaInfoRecord = {
      duration: 55,
      chapters: false,
      tracks: [
        {
          type: 'video',
          index: 0,
          width: 128,
          height: 72,
          duration: 48,
          codec: 'h264',
        },
        { type: 'audio', index: 1, codec: 'aac', channels },
      ],
    };
    if (extension === 'mkv' || fix.sidecar !== undefined)
      info.tracks.push({ type: 'subtitle', index: 2, codec: 'subrip' });
    const onFailure = vi.fn();
    const onProgress = vi.fn();
    const result = await begin(
      'user',
      fix,
      async (_, run) =>
        withLoopbackUrl(
          {
            size,
            async open(start, end, signal) {
              return createReadStream(file, { start, end: end - 1, signal });
            },
          },
          (url) => run(url, info)
        ),
      new AbortController().signal,
      { onFailure, onProgress }
    );
    if (!result || !('id' in result))
      throw new Error('Expected indexed session');
    return { job: sessionFor(result.id)!, onFailure, onProgress, result };
  }

  it('shares embedded captions on the original timeline from a cold seek through EOF', async () => {
    const { job, result } = await create('mkv', {
      mode: 'audio',
      sidecar: 0,
      sidecarCodec: 'subrip',
    });
    try {
      expect(result.sidecar).toBe(0);
      expect(await job.prepare(21_000)).toBe(true);
      expect(job.sidecar(0, 0, 10_000, 'subrip')).toBeUndefined();
      expect(job.sidecar(1, 20_000, 28_000, 'subrip')).toBeUndefined();
      expect(job.sidecar(0, 20_000, 28_000, 'ass')).toBeUndefined();
      await vi.waitFor(
        () => {
          const partial = job.sidecar(0, 22_000, 27_000, 'subrip');
          expect(partial?.complete).toBe(false);
          expect(partial?.text).toMatch(
            /00:00:23\.0\d\d --> 00:00:26\.0\d\d\nAfter seek/
          );
          expect(partial?.text).not.toContain('Opening');
        },
        { timeout: 8000 }
      );
      expect(await job.segment(0)).toBeDefined();
      expect(await job.segment(4)).toBeDefined();
      await vi.waitFor(
        () => {
          const all = job.sidecar(0, 0, 6000, 'subrip');
          expect(all).toMatchObject({ fromMs: 0, toMs: 48000, complete: true });
          expect(all?.text).toContain('Opening');
          expect(all?.text).toContain('After seek');
          expect(all?.text).toContain('Fin');
        },
        { timeout: 8000 }
      );
    } finally {
      job.stop();
    }
  }, 40_000);

  it('keeps A/V available if the optional caption output fails', async () => {
    // The test MP4 lacks the third stream described in the stale metadata.
    const { job } = await create('mp4', {
      mode: 'audio',
      sidecar: 0,
      sidecarCodec: 'subrip',
    });
    try {
      expect(await job.prepare(0)).toBe(true);
      expect(job.sidecar(0, 0, 6000, 'subrip')).toBeUndefined();
      expect(job.failure).toBeUndefined();
    } finally {
      job.stop();
    }
  }, 20_000);

  it.each(['mp4', 'mkv'])(
    'seeks to an independently decodable 10-second GOP in %s',
    async (extension) => {
      const { job, onProgress } = await create(extension, { mode: 'audio' });
      try {
        expect(job.manifest.match(/\.ts/g)).toHaveLength(5);
        expect(job.manifest).toContain('#EXTINF:8.0000,\n4.ts');
        expect(await job.prepare(21_000)).toBe(true);
        expect(await job.segment(2)).toMatch(/2\.ts$/);
        expect(await job.segment(0)).toMatch(/0\.ts$/);
        expect(await job.segment(4)).toMatch(/4\.ts$/);
        expect(onProgress).toHaveBeenCalled();
        expect(JSON.stringify(onProgress.mock.calls)).not.toContain('http');
      } finally {
        job.stop();
      }
    },
    20_000
  );

  it('discards obsolete waiters on seek and trims copied audio preroll', async () => {
    const { job } = await create('mkv', { mode: 'video' });
    try {
      const first = job.segment(0);
      const latest = job.segment(6);
      expect(await first).toBeUndefined();
      expect(await latest).toMatch(/6\.ts$/);
      // The session checks both track timestamps before returning the path.
      expect(job.failure).toBeUndefined();
    } finally {
      job.stop();
    }
  }, 20_000);

  it('refuses a successful mux with the wrong audio channel count', async () => {
    const { job, onFailure } = await create('mp4', { mode: 'remux' }, 6);
    try {
      expect(await job.prepare(0)).toBe(false);
      expect(job.failure).toBe('invalid-output');
      expect(onFailure).toHaveBeenCalledWith('invalid-output');
    } finally {
      job.stop();
    }
  }, 20_000);
});
