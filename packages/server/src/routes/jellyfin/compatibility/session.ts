import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { MediaInfoRecord } from '@aiostreams/core';
import {
  cutsFor,
  hlsArgs,
  inputArgs,
  planFor,
  playlist,
  type Fix,
  type Plan,
} from './plan.js';
import { videoIndex } from './timeline.js';
import { Sidecar } from './sidecar.js';

const MAX_JOBS = 2;
const IDLE_MS = 120_000;
const MAX_PAUSE_MS = 15 * 60_000;
const LIMIT_BYTES = 512 * 1024 * 1024;
const WAIT_MS = 45_000;
export const ffmpeg = process.env.COMPATIBILITY_FFMPEG?.trim();
const sessions = new Map<string, Session>();
let opening = 0;
let extracting = false;
const replacing = new Set<string>();
type Input = (
  signal: AbortSignal,
  run: (url: string, info: MediaInfoRecord) => Promise<void>
) => Promise<void>;

export type Failure =
  | 'busy'
  | 'unavailable'
  | 'timeout'
  | 'unsupported'
  | 'failed'
  | 'invalid-output';
export interface Progress {
  seconds: number;
  speed?: number;
  frame?: number;
}
interface Options {
  ffprobe?: string;
  playKey?: string;
  replace?: string;
  allowsPlan?: (plan: Plan) => boolean;
  onFailure?: (reason: Failure) => void;
  onProgress?: (stats: Progress) => void;
}
interface Worker {
  first: number;
  last: number;
  dir: string;
  process: ChildProcess;
  done: Promise<void>;
  ended: boolean;
  suspended?: boolean;
  failed?: Failure;
  progressAt: number;
  journalBytes: number;
  verified?: Promise<boolean>;
  abort: AbortController;
  sidecar?: Sidecar;
  retryWithoutSidecar?: boolean;
}

const execute = promisify(execFile);

// FFprobe actually decodes a bounded sample. A successful process exit or a
// declared audio stream alone does not mean we obtained a decodable AAC frame.
async function verify(
  path: string,
  plan: Plan,
  start: number,
  length: number,
  ffprobe: string,
  signal: AbortSignal
) {
  const { stdout, stderr } = await execute(
    ffprobe,
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      'mpegts',
      '-threads',
      '2',
      '-read_intervals',
      '%+1.5',
      '-show_frames',
      '-show_entries',
      'frame=media_type,key_frame:stream=codec_name,codec_type,width,height,pix_fmt,channels,start_time,duration,color_transfer,nb_read_frames',
      '-of',
      'json',
      path,
    ],
    { signal, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 }
  );
  if (stderr.trim()) return false;
  const { streams, frames } = JSON.parse(stdout);
  const video = streams?.find(
    (s: { codec_type: string }) => s.codec_type === 'video'
  );
  const audio = streams?.find(
    (s: { codec_type: string }) => s.codec_type === 'audio'
  );
  const first = frames?.find(
    (s: { media_type: string }) => s.media_type === 'video'
  );
  if (
    first?.key_frame !== 1 ||
    video?.codec_name !== 'h264' ||
    !/^yuvj?420p$/.test(video.pix_fmt) ||
    (plan.width && video.width !== plan.width) ||
    (plan.height && video.height !== plan.height) ||
    (plan.toneMap && video.color_transfer !== 'bt709') ||
    // The MPEG-TS muxer adds a 1.4s lead to both tracks.
    !(Math.abs(Number(video.start_time) - start - 1.4) < 0.4) ||
    !(Math.abs(Number(video.duration) - length) < 0.4)
  )
    return false;
  if (plan.audio === undefined) return !audio;
  const channels = plan.stereo ? 2 : plan.channels;
  return (
    audio?.codec_name === 'aac' &&
    Number(audio.nb_read_frames) > 0 &&
    (!channels || audio.channels === channels) &&
    Math.abs(Number(audio.start_time) - Number(video.start_time)) < 0.6
  );
}

/** One rolling window per play. Waiters belong to a single worker. Replacing
 * a worker on seek must never let an obsolete waiter seek the play back. */
class Session {
  readonly id = randomBytes(32).toString('hex');
  readonly manifest: string;
  readonly playKey?: string;
  failure?: Failure;
  private worker?: Worker;
  private selection: Promise<Worker | undefined> = Promise.resolve(undefined);
  private accessed = Date.now();
  private lastSegment = Date.now();
  private requested = -1;
  private timer: NodeJS.Timeout;
  private checking = false;
  constructor(
    readonly owner: string,
    private input: string,
    private plan: Plan,
    private cuts: number[],
    private cancel: AbortController,
    private options: Options
  ) {
    this.playKey = options.playKey;
    this.manifest = playlist(plan.duration, cuts);
    this.timer = setInterval(
      () => void this.trim().catch(() => this.fail('failed')),
      500
    );
    this.timer.unref();
  }

  private fail(reason: Failure) {
    if (this.cancel.signal.aborted) return;
    this.failure = reason;
    this.stop();
    this.options.onFailure?.(reason);
  }

  // FFmpeg appends a newline after closing each file. Validate the completed
  // cut against the index, including on seeks, before releasing the file.
  private async refresh(w: Worker) {
    const journal = join(w.dir, 'complete.csv');
    const size = (await stat(journal).catch(() => undefined))?.size;
    if (!size || size <= w.journalBytes) return;
    const text = await readFile(journal, 'utf8');
    const end = text.lastIndexOf('\n') + 1;
    if (end <= w.journalBytes) return;
    for (const entry of text.slice(w.journalBytes, end).trim().split(/\r?\n/)) {
      const [name, , until] = entry.split(',');
      const n = w.last + 1;
      const expected = this.cuts[n + 1] - this.cuts[w.first];
      if (name !== n + '.ts' || !(Math.abs(Number(until) - expected) < 0.4)) {
        w.failed = 'invalid-output';
        break;
      }
      w.last = n;
    }
    w.journalBytes = end;
  }

  private async trim() {
    const now = Date.now();
    if (now - this.accessed > IDLE_MS || now - this.lastSegment > MAX_PAUSE_MS)
      return this.stop();
    const w = this.worker;
    if (!w || this.checking) return;
    this.checking = true;
    try {
      await this.refresh(w);
      if (w !== this.worker) return;
      if (w.failed) return this.fail(w.failed);
      const names = await readdir(w.dir);
      let bytes = 0;
      for (const name of names) {
        if (!/^\d+\.ts$/.test(name)) continue;
        const index = parseInt(name, 10);
        const file = join(w.dir, name);
        if (
          index <= w.last &&
          index < this.requested - 2 &&
          (index !== w.first || (await w.verified))
        ) {
          await unlink(file).catch(() => {});
          continue;
        }
        bytes += (await stat(file).catch(() => null))?.size ?? 0;
      }
      if (w !== this.worker) return;
      if (bytes > LIMIT_BYTES) return this.fail('failed');
      if (w.ended) return;
      const ahead = w.last - this.requested;
      if (w.suspended) {
        if (ahead <= 1) {
          w.process.kill('SIGCONT');
          w.suspended = false;
          w.progressAt = Date.now();
        }
      } else if (now - w.progressAt > WAIT_MS) return this.fail('timeout');
      else if (ahead >= 6 || (ahead >= 2 && bytes > LIMIT_BYTES / 2)) {
        if (process.platform === 'win32') {
          // No SIGSTOP. Keep the completed window and restart on demand.
          w.ended = true;
          w.process.kill('SIGKILL');
        } else w.suspended = w.process.kill('SIGSTOP');
      }
    } catch (error) {
      if (w === this.worker) throw error;
    } finally {
      this.checking = false;
    }
  }

  private async closeWorker() {
    const w = this.worker;
    this.worker = undefined;
    if (!w) return;
    w.abort.abort();
    if (!w.ended) w.process.kill('SIGKILL');
    await w.done;
    await rm(w.dir, { recursive: true, force: true }).catch(() => {});
  }

  private async start(first: number) {
    await this.closeWorker();
    if (this.cancel.signal.aborted) return;
    const dir = await mkdtemp(join(tmpdir(), 'aio-play-'));
    if (this.cancel.signal.aborted) {
      await rm(dir, { recursive: true, force: true });
      return;
    }
    const child = spawn(
      ffmpeg!,
      hlsArgs(this.input, this.plan, first, this.cuts),
      {
        cwd: dir,
        stdio: [
          'ignore',
          'pipe',
          'pipe',
          this.plan.sidecar ? 'pipe' : 'ignore',
        ],
        windowsHide: true,
      }
    );
    const done = Promise.withResolvers<void>();
    const w: Worker = {
      first,
      last: first - 1,
      dir,
      process: child,
      ended: false,
      progressAt: Date.now(),
      journalBytes: 0,
      abort: new AbortController(),
      done: done.promise,
    };
    this.worker = w;
    const captions = child.stdio[3];
    if (this.plan.sidecar && captions && 'setEncoding' in captions) {
      const channel = new Sidecar(
        Math.round(this.cuts[first] * 1000),
        Math.round(this.plan.duration * 1000)
      );
      w.sidecar = channel;
      captions.setEncoding('utf8');
      captions.on('data', (chunk: string) => channel.push(chunk));
      captions.on('error', () => channel.discard());
    }
    // Keep only error categories. FFmpeg stderr can contain signed URLs,
    // paths, user-controlled metadata and bearer credentials.
    let diagnostic: Failure = 'failed';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (
        /unknown encoder|no such filter|not found|unsupported/i.test(
          chunk.toString()
        )
      )
        diagnostic = 'unsupported';
    });
    let partial = '';
    let lastTime = -1;
    child.stdout?.on('data', (chunk: Buffer) => {
      const blocks = (partial + chunk.toString()).split(
        /progress=(?:continue|end)\s*/
      );
      partial = blocks.pop()!.slice(-4096);
      if (this.worker !== w) return;
      for (const block of blocks) {
        const seconds = Number(/out_time_us=(\d+)/.exec(block)?.[1]) / 1e6;
        if (!Number.isFinite(seconds) || seconds <= lastTime) continue;
        lastTime = seconds;
        w.progressAt = Date.now();
        const speed = Number(/speed=\s*([\d.]+)x/.exec(block)?.[1]);
        const frame = Number(/frame=\s*(\d+)/.exec(block)?.[1]);
        this.options.onProgress?.({
          seconds,
          speed: Number.isFinite(speed) ? speed : undefined,
          frame: Number.isFinite(frame) ? frame : undefined,
        });
      }
    });
    child.once('error', () => {
      w.failed = 'unavailable';
    });
    child.once('close', (code) => {
      if (!w.ended && code !== 0) {
        if (w.sidecar && this.worker === w && !w.failed) {
          // A missing subtitle encoder or bad optional output must not take
          // down the A/V repair. Retry once with only the original A/V plan.
          this.plan.sidecar = undefined;
          w.sidecar = undefined;
          w.retryWithoutSidecar = true;
        } else w.failed ??= diagnostic;
      } else if (code === 0 && !w.failed) {
        w.sidecar?.finish();
      }
      w.ended = true;
      done.resolve();
    });
  }

  touch() {
    this.accessed = Date.now();
  }

  /** Read only what this worker has already demuxed. Never trigger a seek or
   * extend the media lease. Keep one closed segment of slack for pipe delivery. */
  sidecar(ordinal: number, fromMs: number, toMs: number, codec: string) {
    const w = this.worker;
    if (
      !w?.sidecar ||
      w.failed ||
      this.plan.sidecar?.ordinal !== ordinal ||
      this.plan.sidecar.codec !== codec
    )
      return;
    return w.sidecar.window(
      fromMs,
      toMs,
      Math.round(this.cuts[Math.max(w.first, w.last)] * 1000)
    );
  }

  async prepare(startMs: number, signal?: AbortSignal) {
    const n = this.cuts.findIndex((t) => t > startMs / 1000) - 1;
    const abort = () => this.stop();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (await this.segment(n, signal)) return true;
      if (!signal?.aborted) this.fail('invalid-output');
      else this.stop();
      return false;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  // Serialize window selection only. Wait for muxing and verification outside
  // this queue so the next seek can cancel a slow or suspended worker.
  private async select(n: number, signal?: AbortSignal) {
    const active = () => !this.cancel.signal.aborted && !signal?.aborted;
    if (!active()) return;
    const w = this.worker;
    if (w) {
      await this.refresh(w);
      if (!active()) return;
      if (w.failed) {
        this.fail(w.failed);
        return;
      }
    }
    if (
      !w ||
      n < Math.max(w.first, this.requested - 2) ||
      n > Math.max(w.last, this.requested) + 4 ||
      (w.ended && n > w.last)
    ) {
      this.requested = n;
      await this.start(n);
    } else this.requested = Math.max(n, this.requested);
    return this.worker;
  }

  async segment(n: number, signal?: AbortSignal): Promise<string | undefined> {
    if (!Number.isSafeInteger(n) || n < 0 || n >= this.cuts.length - 1) return;
    this.touch();
    this.lastSegment = Date.now();
    const deadline = Date.now() + WAIT_MS;
    this.selection = this.selection
      .then(() => this.select(n, signal))
      .catch(() => {
        this.fail('failed');
        return undefined;
      });
    const w = await this.selection;
    if (!w) return;
    const active = () =>
      this.worker === w && !this.cancel.signal.aborted && !signal?.aborted;
    while (active() && Date.now() < deadline) {
      const ended = w.ended;
      await this.refresh(w).catch(() => {
        w.failed = 'failed';
      });
      if (!active()) return;
      if (w.failed) {
        this.fail(w.failed);
        return;
      }
      if (n <= w.last) {
        const first = w.first;
        w.verified ??= verify(
          join(w.dir, first + '.ts'),
          this.plan,
          this.cuts[first],
          this.cuts[first + 1] - this.cuts[first],
          this.options.ffprobe ?? 'ffprobe',
          w.abort.signal
        ).catch(() => false);
        const valid = await w.verified;
        if (!active()) return;
        if (!valid) {
          this.fail('invalid-output');
          return;
        }
        return join(w.dir, n + '.ts');
      }
      if (ended) {
        if (w.retryWithoutSidecar) return this.segment(n, signal);
        this.fail('invalid-output');
        return;
      }
      await sleep(100);
    }
    if (active()) this.fail('timeout');
  }

  stop() {
    sessions.delete(this.id);
    replacing.delete(this.id);
    clearInterval(this.timer);
    this.cancel.abort();
    void this.closeWorker();
  }
}

export function sessionFor(id: string) {
  return sessions.get(id);
}

export async function begin(
  owner: string,
  fix: Fix,
  open: Input,
  disconnected: AbortSignal,
  options: Options = {}
) {
  const fail = (reason: Failure) => {
    options.onFailure?.(reason);
    return undefined;
  };
  if (!ffmpeg) return fail('unavailable');
  if (disconnected.aborted) return;
  const text = fix.mode === 'subtitle' && fix.burn === false;
  const previous = options.replace && sessions.get(options.replace);
  const replace = !!(
    previous &&
    options.playKey &&
    previous.owner === owner &&
    previous.playKey === options.playKey &&
    !replacing.has(previous.id)
  );
  const jobs = sessions.size + opening;
  if (text ? extracting : jobs >= MAX_JOBS + (replace ? 1 : 0))
    return fail('busy');
  if (text) extracting = true;
  else {
    opening++;
    if (replace) replacing.add(options.replace!);
  }
  const cancel = new AbortController();
  const abort = () => cancel.abort();
  disconnected.addEventListener('abort', abort, { once: true });
  let reason: Failure = 'failed';
  const timer = setTimeout(() => {
    reason = 'timeout';
    abort();
  }, WAIT_MS);
  try {
    type Answer =
      | {
          id: string;
          stereo: boolean;
          toneMapped: boolean;
          hasAudio: boolean;
          sidecar?: number;
        }
      | { text: string };
    const ready = Promise.withResolvers<Answer | undefined>();
    const closed = Promise.withResolvers<void>();
    cancel.signal.addEventListener(
      'abort',
      () => {
        closed.resolve();
        ready.resolve(undefined);
      },
      { once: true }
    );
    void open(cancel.signal, async (url, info) => {
      const plan = planFor(info, fix);
      if (!plan || (options.allowsPlan && !options.allowsPlan(plan))) {
        reason = 'unsupported';
        return;
      }
      if (cancel.signal.aborted) return;
      if (plan.text !== undefined) {
        const { stdout } = await execute(
          ffmpeg!,
          [
            ...inputArgs(url),
            '-map',
            '0:' + plan.text,
            '-f',
            'webvtt',
            'pipe:1',
          ],
          {
            signal: cancel.signal,
            timeout: 30_000,
            killSignal: 'SIGKILL',
            maxBuffer: 4 * 1024 * 1024,
          }
        );
        if (stdout.startsWith('WEBVTT') && stdout.includes('-->'))
          ready.resolve({ text: stdout });
        else reason = 'invalid-output';
        return;
      }
      let cuts: number[];
      try {
        cuts = cutsFor(
          plan.duration,
          plan.encode ? undefined : await videoIndex(url, cancel.signal)
        );
      } catch {
        if (!cancel.signal.aborted) reason = 'unsupported';
        return;
      }
      if (cancel.signal.aborted) return;
      const job = new Session(owner, url, plan, cuts, cancel, options);
      sessions.set(job.id, job);
      ready.resolve({
        id: job.id,
        stereo: plan.stereo,
        toneMapped: plan.toneMap,
        hasAudio: plan.audio !== undefined,
        sidecar: plan.sidecar?.ordinal,
      });
      await closed.promise;
    }).then(
      () => ready.resolve(undefined),
      () => ready.resolve(undefined)
    );
    const result = await ready.promise;
    if (!result || 'text' in result) cancel.abort();
    if (!result && !disconnected.aborted) return fail(reason);
    return result;
  } finally {
    if (text) extracting = false;
    else {
      opening--;
      if (replace) replacing.delete(options.replace!);
    }
    clearTimeout(timer);
    disconnected.removeEventListener('abort', abort);
  }
}
