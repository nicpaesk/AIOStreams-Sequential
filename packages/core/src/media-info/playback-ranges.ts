import { createHash } from 'node:crypto';

type Read = (
  url: string,
  range: string,
  signal: AbortSignal
) => Promise<Response>;
type Renew = (signal: AbortSignal) => Promise<string | undefined>;

interface Options {
  url: string;
  size: number;
  etag: string | null;
  signal: AbortSignal;
  read: Read;
  renew: Renew;
  account(bytes: number): void;
}

const SAMPLE = 16 * 1024;
const expired = new Set([401, 403, 404, 410]);

/** A cancelled seek must not cancel another reader's shared renewal. */
function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Only for server-owned playback targets. A renewed location must represent
 * the same pinned file. Never use a matching filename or byte length alone. */
export function renewableRanges(options: Options) {
  const { size, signal, read, renew, account } = options;
  const tag =
    options.etag && /^"[^"]+"$/.test(options.etag) ? options.etag : undefined;
  const checked = async (res: Response, start: number, end: number) => {
    const range = res.headers.get('content-range');
    if (
      res.status !== 206 ||
      !res.body ||
      range?.toLowerCase() !== `bytes ${start}-${end - 1}/${size}` ||
      (tag && res.headers.get('etag') !== tag)
    ) {
      await res.body?.cancel().catch(() => {});
      throw new Error('Invalid or changed playback range');
    }
    return res;
  };

  // Some CDNs don't provide a strong validator. Bound the identity reads and
  // count them against the same budget as the caption extractor.
  const identity = async (url: string, active: AbortSignal) => {
    const hash = createHash('sha256');
    for (const start of tag ? [0] : [0, Math.floor(size / 2), size - SAMPLE]) {
      active.throwIfAborted();
      const length = tag ? 1 : SAMPLE;
      const end = start + length;
      const res = await checked(
        await read(url, `bytes=${start}-${end - 1}`, active),
        start,
        end
      );
      const reader = res.body!.getReader();
      let bytes = 0;
      try {
        while (bytes < length) {
          const { value, done } = await reader.read();
          if (done) throw new Error('Incomplete file identity');
          account(value.byteLength);
          bytes += value.byteLength;
          if (bytes > length)
            throw new Error('Unexpected file identity length');
          hash.update(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    return tag ?? hash.digest('hex');
  };

  let current = options.url;
  let original: Promise<string | undefined> | undefined = tag
    ? Promise.resolve(tag)
    : undefined;
  let pending: Promise<string> | undefined;
  const refresh = async (expected: string) => {
    const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const next = await waitFor(renew(active), active);
    active.throwIfAborted();
    if (
      !next ||
      next === current ||
      (await identity(next, active)) !== expected
    )
      throw new Error('Playback source could not be renewed');
    active.throwIfAborted();
    current = next;
    return current;
  };

  return async (start: number, end: number, active: AbortSignal) => {
    active.throwIfAborted();
    // Start sampling alongside the first range, once onRead is attached.
    // The first frame never waits for optional identity checks.
    original ??= identity(
      current,
      AbortSignal.any([signal, AbortSignal.timeout(5000)])
    ).catch(() => undefined);
    const before = current;
    const range = `bytes=${start}-${end - 1}`;
    let result = await read(before, range, active);
    if (expired.has(result.status)) {
      await result.body?.cancel().catch(() => {});
      active.throwIfAborted();
      const expected = await waitFor(original, active);
      if (!expected) throw new Error('Cannot verify playback source');
      active.throwIfAborted();
      // One shared resolution for concurrent seeks. Keep a failed renewal
      // terminal for this file so repeated FFmpeg reads cannot spin retries.
      if (current === before) {
        pending ??= refresh(expected).then((next) => {
          pending = undefined;
          return next;
        });
        await waitFor(pending, active);
      }
      active.throwIfAborted();
      result = await read(current, range, active);
    }
    return checked(result, start, end);
  };
}
