import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { TONE_MAP_FILTER, type Fix, type Plan } from './plan.js';

export type RepairReadiness = Readonly<{
  audio: boolean;
  remux: boolean;
  video: boolean;
  colours: boolean;
  picture: boolean;
  text: boolean;
}>;

export function allowsFix(caps: RepairReadiness, fix: Fix): boolean {
  if (fix.mode === 'subtitle' && fix.burn === false)
    return !fix.stereo && caps.text;
  if (fix.stereo && !caps.audio) return false;
  if (fix.mode === 'subtitle') return !!fix.burn && caps.video && caps.picture;
  if (fix.mode === 'colours') return caps.video && caps.colours;
  return caps[fix.mode];
}

// A fresh probe can reveal that the requested repair also needs a tone map,
// an encoder or a different subtitle path. Check the effective plan too.
export function allowsPlan(caps: RepairReadiness, plan: Plan): boolean {
  if (plan.text !== undefined) return caps.text;
  if (plan.stereo && !caps.audio) return false;
  if (plan.picture !== undefined && !caps.picture) return false;
  if (plan.toneMap && !caps.colours) return false;
  return plan.encode ? caps.video : plan.stereo || caps.remux;
}

const execute = promisify(execFile);
const limits = {
  timeout: 4000,
  maxBuffer: 128 * 1024,
  killSignal: 'SIGKILL' as const,
  windowsHide: true,
};

async function supportsInput(path: string, program: 'ffmpeg' | 'ffprobe') {
  const { stdout, stderr } = await execute(path, ['-protocols'], limits);
  const input = stdout.split('Output:')[0].split(/\s+/);
  return (
    stderr.includes(program + ' version ') &&
    input.includes('file') &&
    input.includes('http') &&
    input.includes('tcp')
  );
}

// Check actual output instead of assuming that an advertised encoder or filter
// works in the running container. Inputs are tiny local fixtures, never a play.
async function check(
  ffmpeg: string,
  ffprobe: string
): Promise<RepairReadiness | undefined> {
  const binaries = await Promise.all([
    supportsInput(ffmpeg, 'ffmpeg'),
    supportsInput(ffprobe, 'ffprobe'),
  ]);
  if (!binaries.every(Boolean)) return;

  const cwd = await mkdtemp(join(tmpdir(), 'aio-readiness-'));
  const opts = { ...limits, cwd, signal: AbortSignal.timeout(8000) };
  const convert = (args: string[]) =>
    execute(
      ffmpeg,
      [
        '-nostdin',
        '-v',
        'error',
        '-filter_threads',
        '1',
        '-filter_complex_threads',
        '1',
        ...args,
      ],
      opts
    );

  async function segment(
    name: string,
    args: string[],
    expected: 'audio' | 'video' | 'sdr'
  ) {
    try {
      await convert([
        '-progress',
        'pipe:1',
        '-nostats',
        ...args,
        '-threads',
        '1',
        '-t',
        '0.4',
        '-f',
        'segment',
        '-segment_format',
        'mpegts',
        '-segment_format_options',
        'output_ts_offset=0',
        '-segment_time',
        '6',
        '-segment_start_number',
        '0',
        '-segment_list',
        name + '.csv',
        name + '%d.ts',
      ]);
      const journal = await readFile(join(cwd, name + '.csv'), 'utf8');
      if (!journal.startsWith(name + '0.ts,')) return false;
      const { stdout, stderr } = await execute(
        ffprobe,
        [
          '-v',
          'error',
          '-f',
          'mpegts',
          '-count_frames',
          '-show_entries',
          'stream=codec_name,channels,width,height,color_transfer,color_primaries,color_space,nb_read_frames',
          '-of',
          'json',
          name + '0.ts',
        ],
        opts
      );
      const stream = JSON.parse(stdout).streams?.[0];
      if (stderr.trim() || !(Number(stream?.nb_read_frames) > 0)) return false;
      if (expected === 'audio')
        return stream.codec_name === 'aac' && stream.channels === 2;
      if (
        stream.codec_name !== 'h264' ||
        stream.width !== 64 ||
        stream.height !== 64
      )
        return false;
      return (
        expected !== 'sdr' ||
        (stream.color_transfer === 'bt709' &&
          stream.color_primaries === 'bt709' &&
          stream.color_space === 'bt709')
      );
    } catch {
      return false;
    }
  }

  async function webvtt() {
    try {
      await writeFile(
        join(cwd, 'sample.srt'),
        '1\n00:00:00,000 --> 00:00:00,100\nTest\n'
      );
      const { stdout } = await convert([
        '-i',
        'sample.srt',
        '-map',
        '0:0',
        '-f',
        'webvtt',
        'pipe:1',
      ]);
      return (
        stdout.startsWith('WEBVTT') &&
        stdout.includes('-->') &&
        stdout.includes('Test')
      );
    } catch {
      return false;
    }
  }

  try {
    const source = ['-f', 'lavfi', '-i', 'color=s=64x64:r=10'];
    const encode = [
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '19',
      '-pix_fmt',
      'yuv420p',
    ];
    const [audio, video, text] = await Promise.all([
      segment(
        'audio',
        [
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=48000:cl=5.1',
          '-c:a',
          'aac',
          '-ac',
          '2',
          '-b:a',
          '192k',
        ],
        'audio'
      ),
      segment('video', [...source, ...encode], 'video'),
      webvtt(),
    ]);
    if (!audio && !video && !text) return;
    const [remux, colours, picture] = await Promise.all([
      (video || audio) &&
        segment(
          'copy',
          [
            '-f',
            'mpegts',
            '-i',
            video ? 'video0.ts' : 'audio0.ts',
            '-c',
            'copy',
          ],
          video ? 'video' : 'audio'
        ),
      video &&
        segment(
          'hdr',
          [
            '-f',
            'lavfi',
            '-i',
            'color=s=64x64:r=10,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
            '-vf',
            TONE_MAP_FILTER + 'format=yuv420p',
            ...encode,
            '-color_primaries',
            'bt709',
            '-colorspace',
            'bt709',
            '-color_trc',
            'bt709',
          ],
          'sdr'
        ),
      video &&
        segment(
          'picture',
          [
            ...source,
            '-f',
            'lavfi',
            '-i',
            'color=c=white:s=32x32:r=10',
            '-filter_complex',
            '[1:v]scale=64:64:flags=bilinear[sub];[0:v][sub]overlay=eof_action=pass[v]',
            '-map',
            '[v]',
            ...encode,
          ],
          'video'
        ),
    ]);
    return { audio, video, text, remux, colours, picture };
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

interface Status {
  ffmpeg: string;
  ffprobe: string;
  until: number;
  ready: Promise<RepairReadiness | undefined>;
  value?: RepairReadiness;
}
let status: Status | undefined;

function current(ffprobe: string) {
  const ffmpeg = process.env.COMPATIBILITY_FFMPEG?.trim();
  if (!ffmpeg || !ffprobe) {
    status = undefined;
    return;
  }
  const previous =
    status?.ffmpeg === ffmpeg && status.ffprobe === ffprobe
      ? status
      : undefined;
  if (previous && previous.until > Date.now()) return previous;
  const next: Status = {
    ffmpeg,
    ffprobe,
    until: Infinity,
    // Keep an episode started during a refresh from losing the controls.
    // Only discovery can use this. New jobs always await the current result.
    value: previous?.value,
    ready: check(ffmpeg, ffprobe).catch(() => undefined),
  };
  status = next;
  void next.ready.then((value) => {
    next.value = value;
    next.until = Date.now() + (value ? 15 * 60_000 : 60_000);
  });
  return next;
}

/** Start the shared check without delaying an unrelated system info request. */
export function peekReadiness(ffprobe: string) {
  return current(ffprobe)?.value;
}

export function readiness(ffprobe: string) {
  return current(ffprobe)?.ready ?? Promise.resolve(undefined);
}
