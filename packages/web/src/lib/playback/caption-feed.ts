import { parseCues, type SubtitleCue } from '../subtitles/cues';

export interface CaptionWindow {
  text: string;
  complete?: boolean;
  fromMs?: number;
  toMs?: number;
  durationMs?: number;
  shared?: boolean;
}

export interface CaptionFeed {
  id: string;
  ordinal: number;
  label: string;
  initial?: CaptionWindow;
  load(
    positionMs: number,
    signal: AbortSignal,
    shared: boolean
  ): Promise<CaptionWindow>;
}

/** A user can seek while the very first page is still loading. Keep the
 * previous subtitle selected until the new interval is available. */
export async function firstCaptions(
  feed: CaptionFeed,
  positionMs: number,
  video: HTMLVideoElement | null,
  signal: AbortSignal
) {
  let at = positionMs;
  while (!signal.aborted) {
    const current = new AbortController();
    const abort = () => current.abort();
    signal.addEventListener('abort', abort, { once: true });
    video?.addEventListener('seeking', abort, { once: true });
    try {
      const page = await feed.load(at, current.signal, true);
      if (!current.signal.aborted) return page;
    } catch (reason) {
      if (!current.signal.aborted) throw reason;
    } finally {
      signal.removeEventListener('abort', abort);
      video?.removeEventListener('seeking', abort);
    }
    if (video) at = Math.max(0, Math.round(video.currentTime * 1000));
  }
  throw signal.reason;
}

// Keep partial files distinguishable from ordinary uploads, including when
// the player reopens added tracks in order after changing rendition.
const feeds = new WeakMap<File, CaptionFeed>();
const ordinals = new WeakMap<File, number>();
export const captionOrdinal = (file: File) => ordinals.get(file);
export function captionFile(
  name: string,
  page: CaptionWindow,
  feed: CaptionFeed | undefined,
  ordinal: number
) {
  const file = new File([page.text], name, { type: 'text/vtt' });
  ordinals.set(file, ordinal);
  if (feed && page.complete === false) feeds.set(file, feed);
  return file;
}
export const feedFor = (file: File) => feeds.get(file);

type Range = { from: number; to: number };
function include(ranges: Range[], from: number, to: number) {
  if (to <= from) return;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const other = ranges[i];
    if (other.from > to || other.to < from) continue;
    ranges.splice(i, 1);
    from = Math.min(other.from, from);
    to = Math.max(other.to, to);
  }
  ranges.push({ from, to });
}

// Keep cues across seeks and track changes, scoped to this play. A gap
// without dialogue counts as coverage too. Never infer EOF from the last cue.
type Contents = {
  ranges: Range[];
  cues: Map<string, SubtitleCue>;
  bytes: number;
  duration: number;
  done: boolean;
};
const collected = new WeakMap<CaptionFeed, Contents>();

export function followCaptions(
  feed: CaptionFeed,
  emit: (events: SubtitleCue[]) => void,
  failed: (reason: unknown) => void
) {
  const previous = collected.get(feed);
  const data: Contents = previous ?? {
    ranges: [],
    cues: new Map(),
    bytes: 0,
    duration: Infinity,
    done: false,
  };
  let at = 0,
    stalled = 0,
    retries = 0,
    closed = false;
  let request: { controller: AbortController; at: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    closed = true;
    clearTimeout(timer);
    request?.controller.abort();
    request = undefined;
  };
  const accept = (part: CaptionWindow) => {
    const { fromMs: from, toMs: to, durationMs: duration } = part;
    if (
      part.complete === false &&
      (from === undefined ||
        to === undefined ||
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from < 0 ||
        to < from ||
        (from === to && !part.shared))
    )
      throw new Error('Invalid caption interval');
    if (!part.text.startsWith('WEBVTT')) throw new Error('Invalid captions');
    const events = [];
    for (const cue of parseCues(part.text)) {
      const key = cue.startMs + '-' + cue.endMs + '-' + cue.text;
      if (data.cues.has(key)) continue;
      if (
        (data.bytes += key.length * 2) > 8 * 1024 * 1024 ||
        data.cues.size >= 50000
      )
        throw new Error('Caption limit');
      data.cues.set(key, cue);
      events.push(cue);
    }
    if (duration && Number.isSafeInteger(duration)) data.duration = duration;
    if (part.complete !== false) data.done = true;
    else include(data.ranges, from!, to!);
    if (events.length) emit(events);
  };
  if (previous) emit([...data.cues.values()]);
  else {
    if (feed.initial) accept(feed.initial);
    collected.set(feed, data);
  }
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      read();
    }, ms);
  };
  const read = () => {
    if (
      closed ||
      data.done ||
      request ||
      timer !== undefined ||
      at >= data.duration
    )
      return;
    const covered = data.ranges.find((r) => r.from <= at && at < r.to);
    if (covered && (covered.to - at > 8000 || covered.to >= data.duration))
      return;
    const start = covered?.to ?? at;
    const controller = new AbortController();
    request = { controller, at };
    // A worker that is behind the playhead gets one chance to catch up.
    // After that ask for the index, without starting a second transcode.
    void feed
      .load(start, controller.signal, stalled < 2)
      .then((page) => {
        if (controller.signal.aborted || closed) return;
        request = undefined;
        if (
          page.complete === false &&
          !page.shared &&
          (page.toMs! <= start || page.fromMs! > start)
        )
          throw new Error('Uncovered caption interval');
        accept(page);
        retries = 0;
        if (data.done) return;
        if (page.shared && (page.toMs! <= start || page.fromMs! > start)) {
          stalled++;
          schedule(1000);
        } else {
          stalled = 0;
          if (page.toMs! - at <= 8000) schedule(1000);
        }
      })
      .catch((reason) => {
        if (controller.signal.aborted || closed) return;
        request = undefined;
        if (![400, 404, 422].includes(reason?.status) && ++retries <= 2)
          return schedule(reason?.status === 429 ? 5000 : 1000);
        stop();
        failed(reason);
      });
  };
  return {
    stop,
    position(ms: number, seek = false) {
      if (closed || !Number.isFinite(ms)) return;
      const next = Math.max(0, Math.round(ms));
      if (
        seek ||
        next < at - 1500 ||
        next - at > 10000 ||
        (request && Math.abs(next - request.at) > 30000)
      ) {
        request?.controller.abort();
        request = undefined;
        clearTimeout(timer);
        timer = undefined;
        retries = stalled = 0;
      }
      at = next;
      read();
    },
  };
}
