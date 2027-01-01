const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CUES = 32_000;
const HEADER = 'WEBVTT\n\n';
const timestamp = /^(\d{2,3}):([0-5]\d):([0-5]\d),(\d{3})$/;

function milliseconds(time: string) {
  const m = timestamp.exec(time);
  return m
    ? ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 +
        Number(m[4])
    : NaN;
}

/** One pipe per FFmpeg worker. A seek replaces the worker and its coverage.
 * The pipe must always drain, even when the captions are unusable. */
export class Sidecar {
  private cues: { start: number; end: number; text: string }[] = [];
  private pending = '';
  private bytes = 0;
  private invalid = false;
  private eof = false;

  constructor(
    private readonly startMs: number,
    private readonly durationMs: number
  ) {}

  discard() {
    this.invalid = true;
    this.pending = '';
    this.cues = [];
  }

  /** Input decoded by the stream's UTF-8 decoder, possibly mid-line. */
  push(chunk: string) {
    if (this.invalid) return;
    this.bytes += Buffer.byteLength(chunk);
    if (this.bytes > MAX_BYTES) return this.discard();
    const blocks = (this.pending + chunk).replace(/\r\n/g, '\n').split('\n\n');
    this.pending = blocks.pop()!;
    if (this.pending.length > 64 * 1024) return this.discard();
    for (const block of blocks) {
      const m = /^\d+\n([\d,:]+) --> ([\d,:]+)\n([\s\S]+)$/.exec(block);
      if (!m || this.cues.length >= MAX_CUES) return this.discard();
      const start = milliseconds(m[1]),
        end = milliseconds(m[2]);
      if (!(start < end)) return this.discard();
      const text = m[3].replace(/^\{\\an\d\}/, '').replace(/-->/g, '--&gt;');
      this.cues.push({
        start,
        end,
        text:
          m[1].replace(',', '.') +
          ' --> ' +
          m[2].replace(',', '.') +
          '\n' +
          text +
          '\n\n',
      });
    }
  }

  finish() {
    if (this.pending.trim() || !this.cues.length) this.discard();
    this.eof = true;
  }

  /** Never treat the end of one cue as evidence that the whole movie was
   * scanned. Only a successful worker starting at zero can fill that cache. */
  window(fromMs: number, toMs: number, throughMs: number) {
    if (
      this.invalid ||
      !Number.isSafeInteger(fromMs) ||
      !Number.isSafeInteger(toMs) ||
      fromMs < 0 ||
      fromMs >= toMs ||
      fromMs >= this.durationMs ||
      toMs <= this.startMs
    )
      return;
    const complete = this.eof && this.startMs === 0;
    const from = complete ? 0 : Math.max(fromMs, this.startMs);
    const until = this.eof
      ? this.durationMs
      : Math.min(this.durationMs, throughMs);
    const to = complete
      ? this.durationMs
      : Math.max(from, Math.min(toMs, until));
    const cues = complete
      ? this.cues
      : this.cues.filter((c) => to > from && c.end > from && c.start < to);
    return {
      text: HEADER + cues.map((c) => c.text).join(''),
      fromMs: from,
      toMs: to,
      durationMs: this.durationMs,
      complete,
    };
  }
}
