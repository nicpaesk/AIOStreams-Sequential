import {
  matchesPlaybackTracks,
  readCaptionWindow,
  withConversionInput,
  type MediaSourceRecord,
  type MediaInfoRecord,
} from '@aiostreams/core';
import { planFor, type Fix } from './plan.js';
import type { repairCache } from './cache.js';
import type { Failure } from './session.js';

const reading = new Map<string, AbortController>();
type Input = Parameters<typeof readCaptionWindow>[0];
type Reader = {
  info: MediaInfoRecord;
  input: Input;
  controller: AbortController;
};
const idle = new Map<string, Reader & { timer: NodeJS.Timeout }>();

// Only the owner of the pinned selection can reach this point. Avoid
// resolving another provider URL and repeating identity reads every 30s.
// Never share an active reader across requests or hold an open loopback.
function take(key: string) {
  const entry = idle.get(key);
  if (entry) {
    clearTimeout(entry.timer);
    idle.delete(key);
  }
  return entry;
}
function release(key: string, reader: Reader) {
  if (idle.size >= 16) take(idle.keys().next().value!)?.controller.abort();
  const timer = setTimeout(() => take(key)?.controller.abort(), 75_000).unref();
  idle.set(key, { ...reader, timer });
}

/** One foreground read per play. Seeks supersede earlier requests, including
 * reads that have reached the server before a browser disconnect arrives. */
export async function captionsAt(
  source: MediaSourceRecord,
  playKey: string,
  fix: Fix,
  startMs: number,
  cache: ReturnType<typeof repairCache>,
  disconnect: AbortSignal
): Promise<Awaited<ReturnType<typeof readCaptionWindow>> | Failure | 'small'> {
  if (disconnect.aborted || !fix.subtitleCodec || fix.subtitle === undefined)
    return 'unsupported';
  if (!reading.has(playKey) && reading.size >= 2) return 'busy';
  reading.get(playKey)?.abort();
  const cached = take(playKey);
  const controller = cached?.controller ?? new AbortController();
  reading.set(playKey, controller);
  const timeout = AbortSignal.timeout(20_000);
  const request = AbortSignal.any([disconnect, timeout]);
  const abort = () => controller.abort();
  request.addEventListener('abort', abort, { once: true });
  const signal = controller.signal;
  let reader: Reader | undefined;
  let answer: Awaited<ReturnType<typeof readCaptionWindow>> | undefined;
  let small = false;
  const read = async (info: MediaInfoRecord, input: Input) => {
    const plan = planFor(info, fix);
    if (plan?.text === undefined || !matchesPlaybackTracks(source, info, fix))
      return;
    const duration = Math.round(plan.duration * 1000);
    if (startMs >= duration) return;
    // Keep the bounded whole-file fallback for short clips in other containers.
    small = input.size <= 32 * 1024 * 1024;
    answer = await readCaptionWindow(
      input,
      playKey,
      fix.subtitle!,
      fix.subtitleCodec!,
      startMs,
      duration,
      signal
    );
    if (!answer.complete) reader = { info, input, controller };
  };
  try {
    if (cached) await read(cached.info, cached.input);
    else
      await withConversionInput(
        source,
        signal,
        (_url, info, input) => read(info, input),
        cache,
        abort
      );
    signal.throwIfAborted();
    if (reader) release(playKey, reader);
    return answer ?? 'unsupported';
  } catch {
    if (timeout.aborted) return 'timeout';
    return small && !signal.aborted ? 'small' : 'unsupported';
  } finally {
    request.removeEventListener('abort', abort);
    if (reading.get(playKey) === controller) reading.delete(playKey);
    if (idle.get(playKey)?.controller !== controller) controller.abort();
  }
}
