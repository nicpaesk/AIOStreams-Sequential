import { execFile, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileReader } from '../../core/src/media-info/loopback.js';
import { readCaptionWindow } from '../../core/src/subtitles/window.js';

const execute = promisify(execFile);
const encoders = spawnSync('ffmpeg', ['-encoders'], {
  encoding: 'utf8',
}).stdout;
const available =
  encoders?.includes('libx264') && encoders.includes('mov_text');
const signal = new AbortController().signal;
const durationMs = 7200_000;

describe.skipIf(!available)('remote caption ranges', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aio-ranges-'));
    const clock = (s: number) =>
      new Date(s * 1000).toISOString().slice(11, 19) + ',000';
    await writeFile(
      join(dir, 'lines.srt'),
      Array.from({ length: 1440 }, (_, i) =>
        [
          String(i + 1),
          clock(i * 5 + 1) + ' --> ' + clock(i * 5 + 4),
          'Line ' + i + '!\n',
        ].join('\n')
      ).join('\n')
    );
    const ffmpeg = (...args: string[]) =>
      execute('ffmpeg', ['-nostdin', '-v', 'error', ...args], { cwd: dir });
    // Two hours at one frame per second. Interleave the cues with real
    // picture data so a sequential read of the movie cannot pass.
    await ffmpeg(
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=96x54:rate=1:duration=7200',
      '-i',
      'lines.srt',
      '-map',
      '0:v',
      '-map',
      '1:s',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      '-g',
      '5',
      '-c:s',
      'srt',
      'movie.mkv'
    );
    await ffmpeg(
      '-copyts',
      '-i',
      'movie.mkv',
      '-c:v',
      'copy',
      '-c:s',
      'mov_text',
      'movie.mp4'
    );
    await ffmpeg(
      '-i',
      'movie.mkv',
      '-map',
      '0:s',
      '-c:s',
      'mov_text',
      'compact.mp4'
    );
    await ffmpeg(
      '-i',
      'movie.mkv',
      '-t',
      '120',
      '-c',
      'copy',
      '-live',
      '1',
      'uncued.mkv'
    );
    await ffmpeg('-i', 'movie.mkv', '-t', '55', '-c', 'copy', 'short.mkv');
  }, 20_000);
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function source(name: string) {
    const path = join(dir, name);
    const { size } = await stat(path);
    const reads: number[] = [];
    const input: FileReader = {
      size,
      async open(start, end, signal) {
        reads.push(start);
        return createReadStream(path, { start, end: end - 1, signal });
      },
    };
    return { input, reads };
  }

  it.each([
    ['movie.mkv', 'subrip'],
    ['movie.mp4', 'mov_text'],
  ])('seeks by index in %s without retaining a reader', async (file, codec) => {
    const { input } = await source(file);
    let bytes = 0;
    input.onRead = (n) => {
      bytes += n;
    };
    const first = await readCaptionWindow(
      input,
      file,
      0,
      codec,
      3600_000,
      durationMs,
      signal
    );
    expect(first).toMatchObject({
      fromMs: 3590_000,
      toMs: 3630_000,
      durationMs,
      complete: false,
    });
    expect(first.text).toContain('01:00:01.000 --> 01:00:04.000\nLine 720!');
    expect(first.text).not.toContain('Line 726!');
    expect(first.text).not.toContain('Line 0!');
    expect(bytes).toBeLessThan(input.size / 4);
    const next = await source(file);
    const last = await readCaptionWindow(
      next.input,
      file,
      0,
      codec,
      durationMs - 1000,
      durationMs,
      signal
    );
    expect(last).toMatchObject({
      toMs: durationMs,
      durationMs,
      complete: false,
    });
    expect(last.text).toContain('01:59:56.000 --> 01:59:59.000\nLine 1439!');
    expect(next.reads.length).toBeGreaterThan(0);
    expect(next.reads).not.toContain(0);
  });

  it('can walk and revisit Matroska clusters without a Cues table', async () => {
    const file = 'uncued.mkv';
    const { input } = await source(file);
    for (const seconds of [40, 97, 5]) {
      const result = await readCaptionWindow(
        input,
        file,
        0,
        'subrip',
        seconds * 1000,
        120000,
        signal
      );
      expect(result.complete).toBe(false);
      expect(result.text).toContain('Line ' + Math.floor(seconds / 5) + '!');
      expect(result.text).not.toContain('Line 15!');
    }
  });

  it.each([
    ['short.mkv', 'subrip', 55000, 11],
    ['compact.mp4', 'mov_text', durationMs, 1440],
  ] as const)(
    'fetches all of %s when whole-track access is inexpensive',
    async (file, codec, duration, count) => {
      const { input } = await source(file);
      const result = await readCaptionWindow(
        input,
        file,
        0,
        codec,
        0,
        duration,
        signal
      );
      expect(result).toMatchObject({
        complete: true,
        fromMs: 0,
        toMs: duration,
        durationMs: duration,
      });
      expect(result.text.match(/ --> /g)).toHaveLength(count);
    }
  );

  it('never promotes a truncated sample table to a complete track', async () => {
    const bytes = await readFile(join(dir, 'compact.mp4'));
    const timing = bytes.lastIndexOf('stts');
    expect(timing).toBeGreaterThan(0);
    // Keep only the first timing run. The media data itself remains intact.
    bytes.writeUInt32BE(1, timing + 8);
    const input: FileReader = {
      size: bytes.length,
      open: async (start, end) => Readable.from([bytes.subarray(start, end)]),
    };
    await expect(
      readCaptionWindow(input, 'broken', 0, 'mov_text', 0, durationMs, signal)
    ).rejects.toThrow('Missing samples');
  });

  it('rejects a mismatched selection, cancelled request or truncated range', async () => {
    const { input } = await source('movie.mkv');
    const read = (ordinal: number, codec: string, s = signal) =>
      readCaptionWindow(input, 'invalid', ordinal, codec, 0, durationMs, s);
    await expect(read(1, 'subrip')).rejects.toThrow('Wrong subtitle');
    await expect(read(0, 'ass')).rejects.toThrow('Wrong subtitle');
    await expect(read(0, 'subrip', AbortSignal.abort())).rejects.toThrow();
    input.open = async () => Readable.from([]);
    await expect(read(0, 'subrip')).rejects.toThrow('Incomplete caption range');
  });
});
