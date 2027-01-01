import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { MediaInfoRecord } from '@aiostreams/core';
import {
  hlsArgs,
  inputArgs,
  planFor,
  playlist,
  SEGMENT_SECONDS,
  segmentCount,
  type Fix,
  type Plan,
} from './plan.js';

const MAX_JOBS = 2;
const IDLE_MS = 120_000;
const LIMIT_BYTES = 512 * 1024 * 1024;
const WAIT_MS = 45_000;
export const ffmpeg = process.env.COMPATIBILITY_FFMPEG?.trim();
const sessions = new Map<string, Session>();
let opening = 0;
type Input = (
  signal: AbortSignal,
  run: (url: string, info: MediaInfoRecord) => Promise<void>
) => Promise<void>;
interface Worker {
  first: number;
  last: number;
  dir: string;
  process: ChildProcess;
  done: Promise<void>;
  ended: boolean;
  suspended?: boolean;
}

/** One rolling window per play. A seek outside the window restarts at that segment.
 * Only completed, atomically renamed files are served. */
class Session {
  readonly id = randomBytes(32).toString('hex');
  owner: string;
  manifest: string;
  private plan: Plan;
  private input: string;
  private cancel: AbortController;
  private worker?: Worker;
  private starting?: Promise<void>;
  private accessed = Date.now();
  private requested = -1;
  private timer: NodeJS.Timeout;
  private checking = false;
  constructor(owner: string, url: string, plan: Plan, cancel: AbortController) {
    this.owner = owner;
    this.input = url;
    this.plan = plan;
    this.cancel = cancel;
    this.manifest = playlist(plan.duration);
    this.timer = setInterval(
      () => void this.trim().catch(() => this.stop()),
      500
    );
    this.timer.unref();
  }

  private async trim() {
    if (Date.now() - this.accessed > IDLE_MS) return this.stop();
    const w = this.worker;
    if (!w || this.checking) return;
    this.checking = true;
    try {
      const names = await readdir(w.dir);
      let bytes = 0;
      for (const name of names) {
        if (!/^\d+\.ts(\.tmp)?$/.test(name)) continue;
        const index = parseInt(name, 10);
        const file = join(w.dir, name);
        if (name.endsWith('.ts')) {
          w.last = Math.max(w.last, index);
          if (index < this.requested - 2) {
            await unlink(file).catch(() => {});
            continue;
          }
        }
        bytes += (await stat(file).catch(() => null))?.size ?? 0;
      }
      if (w !== this.worker) return;
      if (bytes > LIMIT_BYTES) return this.stop();
      // Backpressure keeps an idle player from converting the whole film.
      if (w.ended) return;
      const ahead = w.last - this.requested;
      if (w.suspended) {
        if (ahead <= 1) {
          w.process.kill('SIGCONT');
          w.suspended = false;
        }
      } else if (ahead >= 6 || (ahead >= 2 && bytes > LIMIT_BYTES / 2)) {
        if (process.platform === 'win32') w.process.kill('SIGKILL');
        else w.suspended = w.process.kill('SIGSTOP');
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
    if (!w.ended) w.process.kill('SIGKILL');
    await w.done;
    await rm(w.dir, { recursive: true, force: true }).catch(() => {});
  }

  private async start(first: number) {
    await this.closeWorker();
    this.cancel.signal.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(), 'aio-play-'));
    if (this.cancel.signal.aborted) {
      await rm(dir, { recursive: true, force: true });
      return;
    }
    const child = spawn(ffmpeg!, hlsArgs(this.input, this.plan, first), {
      cwd: dir,
      stdio: 'ignore',
    });
    const w: Worker = {
      first,
      last: first - 1,
      dir,
      process: child,
      ended: false,
      done: new Promise((resolve) => {
        child.once('error', () => resolve());
        child.once('close', () => resolve());
      }),
    };
    this.worker = w;
    void w.done.then(() => {
      w.ended = true;
    });
  }

  touch() {
    this.accessed = Date.now();
  }

  async prepare(startMs: number) {
    const first = Math.floor(startMs / (1000 * SEGMENT_SECONDS));
    return !!(await this.segment(first));
  }

  async segment(n: number): Promise<string | undefined> {
    if (
      !Number.isSafeInteger(n) ||
      n < 0 ||
      n >= segmentCount(this.plan.duration)
    )
      return;
    this.touch();
    const deadline = Date.now() + WAIT_MS;
    let started = false;
    while (!this.cancel.signal.aborted && Date.now() < deadline) {
      if (this.starting) {
        await this.starting;
        continue;
      }
      const w = this.worker;
      if (w) {
        const path = join(w.dir, n + '.ts');
        if (await stat(path).catch(() => null)) {
          this.requested = Math.max(this.requested, n);
          return path;
        }
        if (w !== this.worker || this.starting) continue;
        if (
          !w.ended &&
          n >= Math.max(w.first, this.requested - 2) &&
          n <= Math.max(w.last, this.requested) + 4
        ) {
          this.requested = Math.max(this.requested, n);
          await sleep(100);
          continue;
        }
        if (started) return;
      }
      started = true;
      this.requested = n;
      this.starting = this.start(Math.max(0, n - 2)).finally(() => {
        this.starting = undefined;
      });
      await this.starting;
    }
  }

  stop() {
    sessions.delete(this.id);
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
  disconnected: AbortSignal
) {
  if (!ffmpeg || sessions.size + opening >= MAX_JOBS) return;
  opening++;
  const cancel = new AbortController();
  const abort = () => cancel.abort();
  disconnected.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, WAIT_MS);
  try {
    type Answer =
      | { id: string; stereo: boolean; toneMapped: boolean }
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
    if (disconnected.aborted) return;
    void open(cancel.signal, async (url, info) => {
      const plan = planFor(info, fix);
      if (!plan || cancel.signal.aborted) return;
      if (plan.text !== undefined) {
        const { stdout } = await promisify(execFile)(
          ffmpeg!,
          [
            ...inputArgs(url),
            '-map',
            '0:' + plan.text,
            '-f',
            'webvtt',
            'pipe:1',
          ],
          { signal: cancel.signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
        );
        if (stdout.startsWith('WEBVTT') && stdout.includes('-->'))
          ready.resolve({ text: stdout });
        return;
      }
      const job = new Session(owner, url, plan, cancel);
      sessions.set(job.id, job);
      ready.resolve({
        id: job.id,
        stereo: plan.stereo,
        toneMapped: plan.toneMap,
      });
      await closed.promise;
    }).then(
      () => ready.resolve(undefined),
      () => ready.resolve(undefined)
    );
    const result = await ready.promise;
    if (!result || 'text' in result) cancel.abort();
    return result;
  } finally {
    opening--;
    clearTimeout(timer);
    disconnected.removeEventListener('abort', abort);
  }
}
