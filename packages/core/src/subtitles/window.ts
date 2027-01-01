import type { FileReader } from '../media-info/loopback.js';
import { readAll, type ByteReader } from './byte-reader.js';
import { subtitleCodec } from './file-subtitle.js';
import { MatroskaHarvest } from './harvest/matroska.js';
import { Mp4Harvest } from './harvest/mp4.js';
import type { HarvestedEvent } from './harvest/index.js';
import { openMatroska, type MkvFile } from './matroska/file.js';
import { openMp4, type Mp4File } from './mp4/file.js';

type Index =
  | { mkv: Omit<MkvFile, 'reader'>; anchors: Map<number, number> }
  | { mp4: Omit<Mp4File, 'reader'> };
type Entry = { index: Index; size: number; weight: number; expires: number };
// Cache parsed offsets only. A replacement reader must never inherit the
// previous request's stream, credentials or cancellation signal.
const indexes = new Map<string, Entry>();
const MAX_WEIGHT = 16 * 1024 * 1024;

async function indexFor(key: string, reader: ByteReader, size: number) {
  const prior = indexes.get(key);
  if (prior && prior.expires > Date.now() && prior.size === size)
    return prior.index;
  indexes.delete(key);
  const start = await readAll(reader, 0, 256 * 1024);
  const matroska = await openMatroska(reader, start);
  let index: Index;
  let weight = 64 * 1024;
  if (matroska) {
    const { subtitles, scaleMs, cues, clusters, firstCluster } = matroska;
    index = {
      mkv: { subtitles, scaleMs, cues, clusters, firstCluster },
      anchors: new Map(),
    };
    for (const list of cues.values()) weight += 112 * list.length;
    weight += clusters.length * 72;
    for (const s of subtitles)
      weight +=
        (s.header.length +
          (s.name?.length ?? 0) +
          (s.language?.length ?? 0) +
          s.codec.length) *
          2 +
        (s.encoding?.settings?.buffer.byteLength ?? 0) +
        512;
  } else {
    const file = await openMp4(reader, start);
    if (!file) throw new Error('Unsupported subtitle container');
    index = { mp4: { samples: file.samples, subtitles: file.subtitles } };
    for (const list of file.samples.values()) weight += list.length * 96;
    for (const track of file.subtitles)
      weight +=
        512 + ((track.name?.length ?? 0) + (track.language?.length ?? 0)) * 2;
  }
  if (weight <= MAX_WEIGHT) {
    let used = weight;
    for (const e of indexes.values()) used += e.weight;
    for (const [id, e] of indexes) {
      if (used <= MAX_WEIGHT && indexes.size < 32) break;
      indexes.delete(id);
      used -= e.weight;
    }
    indexes.set(key, { index, size, weight, expires: Date.now() + 5 * 60_000 });
  }
  return index;
}

function clock(ms: number) {
  const t = Math.max(0, Math.round(ms));
  const pad = (v: number, n = 2) => String(Math.floor(v)).padStart(n, '0');
  return (
    pad(t / 3600000) +
    ':' +
    pad((t / 60000) % 60) +
    ':' +
    pad((t / 1000) % 60) +
    '.' +
    pad(t % 1000, 3)
  );
}

function asVtt(events: HarvestedEvent[], ass: boolean) {
  const lines = ['WEBVTT\n\n'];
  const seen = new Set<string>();
  let size = 0;
  for (const event of events.sort((a, b) => a.startMs - b.startMs)) {
    if (
      !Number.isFinite(event.startMs) ||
      !Number.isFinite(event.endMs) ||
      event.endMs <= event.startMs
    )
      continue;
    let text = event.text;
    if (ass) {
      text = text.split(',').slice(8).join(',');
      if (/\{[^}]*\\p[1-9]/.test(text)) continue;
      text = text
        .replace(/\{[^}]*\}/g, '')
        .replace(/\\n/gi, '\n')
        .replace(/\\h/g, ' ');
    }
    text = text
      .trim()
      .replace(/-->/g, '--&gt;')
      .replace(/\r/g, '')
      .replace(/\n{2,}/g, '\n');
    if (!text) continue;
    const cue =
      clock(event.startMs) +
      ' --> ' +
      clock(event.endMs) +
      '\n' +
      text +
      '\n\n';
    if (seen.has(cue)) continue;
    if ((size += Buffer.byteLength(cue)) > 4 * 1024 * 1024 - 8)
      throw new Error('Captions too large');
    seen.add(cue);
    lines.push(cue);
  }
  return lines.join('');
}

/** Same demuxers as the page player, with a bounded set of exact reads.
 * A short interval can contain zero lines. It is never a complete file. */
export async function readCaptionWindow(
  input: FileReader,
  playKey: string,
  ordinal: number,
  codec: string,
  positionMs: number,
  durationMs: number,
  signal: AbortSignal
) {
  let remaining = 64 * 1024 * 1024;
  let calls = 0;
  // Reuse the initial range within this request. A small file may already
  // be completely resident, and a cold start often reads its first cues.
  let prefix: Uint8Array | undefined;
  const reader: ByteReader = {
    async read(start, length) {
      signal.throwIfAborted();
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !Number.isSafeInteger(length) ||
        length < 0
      )
        throw new Error('Bad caption range');
      const count = Math.min(512 * 1024, length, input.size - start);
      if (count <= 0) return new Uint8Array();
      if (prefix && start + count <= prefix.length)
        return prefix.subarray(start, start + count);
      if (++calls > 192 || (remaining -= count) < 0)
        throw new Error('Caption read limit');
      const stream = await input.open(start, start + count, signal);
      const stop = () => stream.destroy();
      signal.addEventListener('abort', stop, { once: true });
      const result = new Uint8Array(count);
      let offset = 0;
      try {
        signal.throwIfAborted();
        for await (const chunk of stream) {
          input.onRead?.(chunk.length);
          signal.throwIfAborted();
          result.set(chunk, offset);
          offset += chunk.length;
        }
      } finally {
        signal.removeEventListener('abort', stop);
        stream.destroy();
      }
      if (offset !== count) throw new Error('Incomplete caption range');
      if (start === 0) prefix = result;
      return result;
    },
  };
  if (
    !Number.isSafeInteger(positionMs) ||
    positionMs < 0 ||
    !Number.isFinite(durationMs) ||
    durationMs <= positionMs
  )
    throw new Error('Outside movie');
  signal.throwIfAborted();
  const index = await indexFor(playKey, reader, input.size);
  const fromMs = Math.max(0, positionMs - 10_000);
  const toMs = Math.min(durationMs, positionMs + 30_000);
  let complete = false;
  let events: HarvestedEvent[] = [];
  let ass = false;
  if ('mkv' in index) {
    const movie = index.mkv;
    const track = movie.subtitles[ordinal];
    if (
      !track ||
      subtitleCodec(track) !== codec ||
      !['text', 'ass'].includes(track.kind ?? '')
    )
      throw new Error('Wrong subtitle');
    ass = track.kind === 'ass';
    const list = movie.cues.get(track.number);
    if (list?.length) {
      const chosen =
        list.length <= 12
          ? list
          : list.filter(
              (c) =>
                c.timeMs < toMs && c.timeMs + (c.durationMs ?? 5000) > fromMs
            );
      if (chosen.length) {
        const selected = {
          ...movie,
          reader,
          cues: new Map([[track.number, chosen]]),
        };
        events = await new MatroskaHarvest(selected, track).readBatch(signal);
        if (events.length < chosen.length)
          throw new Error('Incomplete subtitle index');
        complete = chosen.length === list.length;
      }
    } else {
      const clusters = [
        ...movie.clusters,
        ...Array.from(index.anchors, ([timeMs, at]) => ({ timeMs, at })),
      ];
      const scan = new MatroskaHarvest(
        { ...movie, reader, clusters },
        track,
        undefined,
        true
      );
      events = await scan.scanWindow(fromMs, toMs, signal, (ms, at) => {
        if (index.anchors.size >= 512)
          index.anchors.delete(index.anchors.keys().next().value!);
        index.anchors.set(ms, at);
      });
    }
  } else {
    const movie = index.mp4;
    const track = movie.subtitles[ordinal];
    if (!track || subtitleCodec(track) !== codec || track.kind !== 'text')
      throw new Error('Wrong subtitle');
    const list = movie.samples.get(track.number);
    if (!list?.length) throw new Error('Missing samples');
    // Measure the span including interleaved video. A long movie can
    // still put every subtitle in one small, inexpensive region.
    const compact =
      list.reduce((max, s) => Math.max(max, s.at + s.size), 0) -
        list.reduce((min, s) => Math.min(min, s.at), Infinity) <=
      512 * 1024;
    const chosen =
      compact || list.length <= 12
        ? list
        : list.filter((c) => c.startMs < toMs && c.endMs > fromMs);
    const selected = {
      ...movie,
      reader,
      samples: new Map([[track.number, chosen]]),
    };
    events = await new Mp4Harvest(selected, track).readBatch(signal);
    complete = chosen.length === list.length && events.length === list.length;
  }
  signal.throwIfAborted();
  if (!complete)
    events = events.filter((e) => e.endMs > fromMs && e.startMs < toMs);
  const text = asVtt(events, ass);
  if (complete && !text.includes('-->')) throw new Error('Empty captions');
  return {
    text,
    complete,
    durationMs,
    fromMs: complete ? 0 : fromMs,
    toMs: complete ? durationMs : toMs,
  };
}
