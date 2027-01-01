import type { MediaSourceRecord } from '../jellyfin/types.js';
import { appConfig, constants } from '../utils/index.js';
import { parsePlaybackUrl } from '../debrid/utils.js';
import { decodeStoreAuth, resolvePlaybackTarget } from '../main/failover.js';
import { unwrapProxyUrl } from '../proxy/token.js';
import { decodeEngineStreamUrl } from '../engine/urls.js';
import {
  httpReader,
  qbittorrentReader,
  torrentReader,
  usenetReader,
} from './readers.js';
import { probeMediaInfo } from './ffprobe.js';
import { withLoopbackUrl } from './loopback.js';
import type { OpenedFile } from './probe.js';
import type { MediaInfoRecord } from './record.js';

// As for pre-play probes, never introduce another IP for a direct debrid play.
// Only the server's own memo can name the file. No user-supplied input URLs.
export function canConvertSource(source: MediaSourceRecord): boolean {
  if (
    source.notice ||
    source.needs ||
    source.live ||
    !/^https?:\/\//i.test(source.url)
  )
    return false;
  const { service, proxied } = source.extension;
  return (
    !!proxied ||
    service === constants.TORBOX_SERVICE ||
    service === constants.AIOSTREAMS_SERVICE ||
    !!decodeEngineStreamUrl(source.url)
  );
}

export async function openConversionFile(
  source: MediaSourceRecord,
  signal: AbortSignal
): Promise<OpenedFile> {
  signal.throwIfAborted();
  if (!canConvertSource(source)) throw new Error('Unavailable source');
  const { service, proxied } = source.extension;
  const url = source.url;
  const upstream = unwrapProxyUrl(url);
  const target = parsePlaybackUrl(upstream);
  const store = target && decodeStoreAuth(target);
  let file = url;
  if (target) {
    if (
      !store ||
      (store.id !== constants.AIOSTREAMS_SERVICE &&
        store.id !== constants.TORBOX_SERVICE &&
        !(proxied && upstream !== url))
    ) {
      throw new Error('Unavailable service');
    }
    const resolved = await resolvePlaybackTarget(target, {}, signal);
    if (!resolved) throw new Error('File unavailable');
    file = resolved;
  }
  signal.throwIfAborted();
  const stream = decodeEngineStreamUrl(file);
  if (stream?.kind === 'torrent') return torrentReader(stream.token);
  if (stream?.kind === 'usenet') return usenetReader(stream.token);
  if (stream?.kind === 'qbittorrent') return qbittorrentReader(stream.token);
  if (!proxied && (store?.id ?? service) !== constants.TORBOX_SERVICE)
    throw new Error('Unavailable service');
  // Only an owned target can be resolved again. Do not refresh an arbitrary
  // URL supplied by an addon, switch version, or enter the failover chain.
  const renew = target
    ? async (active: AbortSignal) => {
        const next = await resolvePlaybackTarget(target, {}, active);
        return next &&
          /^https?:\/\//i.test(next) &&
          !decodeEngineStreamUrl(next)
          ? next
          : undefined;
      }
    : undefined;
  return httpReader(file, signal, {}, 'playback', renew);
}

/** Keep remote credentials out of both subprocesses and close the reader on stop. */
export async function withConversionInput(
  source: MediaSourceRecord,
  signal: AbortSignal,
  run: (url: string, info: MediaInfoRecord, input: OpenedFile) => Promise<void>,
  cache?: {
    probe(size: number): MediaInfoRecord | undefined;
    saveProbe(size: number, info: MediaInfoRecord): void;
  },
  abortCaptionScan?: () => void
): Promise<void> {
  const file = await openConversionFile(source, signal);
  signal.throwIfAborted();
  // Extracting one embedded text track can otherwise download a whole movie.
  // Count across seeks, including the probe. Cancel the job so FFmpeg cannot
  // return an apparently valid WebVTT with the later cues silently missing.
  const onRead = file.onRead;
  if (abortCaptionScan) {
    let remaining = 64 * 1024 * 1024;
    file.onRead = (bytes) => {
      onRead?.(bytes);
      remaining -= bytes;
      if (remaining < 0 && !signal.aborted) abortCaptionScan();
    };
  }
  try {
    await withLoopbackUrl(file, async (url) => {
      let info = cache?.probe(file.size);
      if (!info) {
        info = await probeMediaInfo(
          appConfig.mediaInfo.ffprobePath,
          url,
          signal,
          true
        );
        if (!info) throw new Error('Unknown file');
        signal.throwIfAborted();
        cache?.saveProbe(file.size, info);
      }
      signal.throwIfAborted();
      await run(url, info, file);
    });
  } finally {
    // A caption reader may be reused after the loopback server closes.
    // Later intervals have their own budget and cancellation signal.
    if (abortCaptionScan) file.onRead = onRead;
  }
}
