/**
 * A copied track is only seekable at sync samples. Read the container's index
 * through the same bounded loopback reader as FFmpeg. Never walk the movie
 * data to build a playlist or silently switch to a video encoder.
 */
const MAX_INDEX = 8 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const HEADER = 128 * 1024;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unsupported media index');
}

type Read = (offset: number, bytes: number) => Promise<Buffer>;

export async function videoIndex(url: string, signal: AbortSignal) {
  check(new URL(url).hostname === '127.0.0.1');
  let budget = MAX_INDEX + 4 * HEADER;
  const read: Read = async (offset, bytes) => {
    check(Number.isSafeInteger(offset) && offset >= 0);
    check(bytes > 0 && (budget -= bytes) >= 0);
    const res = await fetch(url, {
      signal,
      redirect: 'error',
      headers: { Range: 'bytes=' + offset + '-' + (offset + bytes - 1) },
    });
    if (
      res.status !== 206 ||
      Number(res.headers.get('content-length')) > bytes
    ) {
      await res.body?.cancel();
      throw new Error('Media index range unavailable');
    }
    return Buffer.from(await res.arrayBuffer());
  };
  const head = await read(0, HEADER);
  return head.readUInt32BE() === 0x1a45dfa3
    ? matroska(head, read)
    : mp4(head, read);
}

// EBML IDs include the leading length bit, sizes do not.
function integer(b: Buffer, at: number, size: boolean) {
  const byte = b.readUInt8(at);
  check(byte);
  const bytes = Math.clz32(byte) - 23;
  check(bytes <= (size ? 8 : 4));
  let value = size ? byte & (255 >> bytes) : byte;
  for (let i = 1; i < bytes; i++) value = value * 256 + b.readUInt8(at + i);
  return { value, next: at + bytes };
}
function element(b: Buffer, at = 0) {
  const id = integer(b, at, false);
  const size = integer(b, id.next, true);
  return { id: id.value, start: size.next, end: size.next + size.value };
}
function* children(b: Buffer, id: number) {
  let count = 0;
  for (let i = 0; i < b.length; ) {
    check(++count <= MAX_ENTRIES);
    const e = element(b, i);
    if (e.end > b.length) break;
    if (e.id === id) yield b.subarray(e.start, e.end);
    i = e.end;
  }
}
function numberOf(b: Buffer, id: number) {
  const child = children(b, id).next().value;
  if (!child) return;
  return child.readUIntBE(0, child.length);
}
async function matroska(head: Buffer, read: Read) {
  const segment = element(head, element(head).end);
  check(segment.id === 0x18538067);
  const data = head.subarray(segment.start);
  const info = children(data, 0x1549a966).next().value;
  const tracks = children(data, 0x1654ae6b).next().value;
  check(info && tracks);
  const scale = (numberOf(info, 0x2ad7b1) ?? 1_000_000) / 1e9;
  const video = Array.from(children(tracks, 0xae)).find(
    (t) => numberOf(t, 0x83) === 1
  );
  check(video);
  const number = numberOf(video, 0xd7);
  check(number);
  const id = 0x1c53bb6b;
  let cues = children(data, id).next().value;
  if (!cues) {
    const seek = children(data, 0x114d9b74).next().value;
    check(seek);
    const entry = Array.from(children(seek, 0x4dbb)).find(
      (e) => numberOf(e, 0x53ab) === id
    );
    check(entry);
    const pos = numberOf(entry, 0x53ac);
    check(pos !== undefined);
    const offset = segment.start + pos;
    const prefix = await read(offset, HEADER);
    const e = element(prefix);
    check(e.id === id && e.end <= MAX_INDEX);
    const all = e.end <= prefix.length ? prefix : await read(offset, e.end);
    check(e.end <= all.length);
    cues = all.subarray(e.start, e.end);
  }
  const times: number[] = [];
  for (const cue of children(cues, 0xbb)) {
    if (
      !Array.from(children(cue, 0xb7)).some((t) => numberOf(t, 0xf7) === number)
    )
      continue;
    const time = numberOf(cue, 0xb3);
    check(time !== undefined);
    times.push(time * scale);
  }
  return times;
}

function atom(b: Buffer, at = 0) {
  const type = b.toString('latin1', at + 4, at + 8);
  const length = b.readUInt32BE(at);
  const size = length === 1 ? Number(b.readBigUInt64BE(at + 8)) : length;
  const header = length === 1 ? 16 : 8;
  check(Number.isSafeInteger(size) && size >= header);
  return { type, size, header };
}
function* boxes(b: Buffer, type: string) {
  let count = 0;
  for (let at = 0; at < b.length; ) {
    check(++count <= MAX_ENTRIES);
    const box = atom(b, at);
    check(at + box.size <= b.length);
    if (box.type === type) yield b.subarray(at + box.header, at + box.size);
    at += box.size;
  }
}
function box(b: Buffer, type: string) {
  const child = boxes(b, type).next().value;
  check(child);
  return child;
}
async function mp4(head: Buffer, read: Read) {
  let at = 0;
  for (let i = 0; i < 32; i++) {
    const header =
      at + 16 <= head.length ? head.subarray(at) : await read(at, 16);
    const { type, size, header: skip } = atom(header);
    if (type === 'moov') {
      check(size <= MAX_INDEX);
      const all = header.length >= size ? header : await read(at, size);
      check(all.length >= size);
      for (const track of boxes(all.subarray(skip, size), 'trak')) {
        const mdia = box(track, 'mdia');
        if (box(mdia, 'hdlr').toString('latin1', 8, 12) !== 'vide') continue;
        const mdhd = box(mdia, 'mdhd');
        const scale = mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12);
        check(scale);
        const stbl = box(box(mdia, 'minf'), 'stbl');
        const sync = box(stbl, 'stss');
        const count = sync.readUInt32BE(4);
        check(count && count <= MAX_ENTRIES && sync.readUInt32BE(8) === 1);
        // Accumulate decoding time and composition offset only at sync samples.
        const pts = new Array<number>(count).fill(0);
        const accumulate = (table: Buffer, composition: boolean) => {
          let sample = 1,
            time = 0,
            next = 0;
          const rows = table.readUInt32BE(4);
          check(rows * 8 + 8 <= table.length);
          for (let row = 8; row < 8 + rows * 8 && next < count; row += 8) {
            const samples = table.readUInt32BE(row);
            const delta =
              composition && table[0] === 1
                ? table.readInt32BE(row + 4)
                : table.readUInt32BE(row + 4);
            while (next < count) {
              const index = sync.readUInt32BE(8 + 4 * next);
              check(index >= sample);
              if (index >= sample + samples) break;
              pts[next++] += composition
                ? delta
                : time + (index - sample) * delta;
            }
            sample += samples;
            time += samples * delta;
          }
          check(next === count);
        };
        accumulate(box(stbl, 'stts'), false);
        const ctts = boxes(stbl, 'ctts').next().value;
        if (ctts) accumulate(ctts, true);
        return pts.map((t) => (t - pts[0]) / scale);
      }
      break;
    }
    at += size;
  }
  throw new Error('Missing video sample index');
}
