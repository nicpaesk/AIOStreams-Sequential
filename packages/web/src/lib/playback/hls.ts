export const HLS = 'application/vnd.apple.mpegurl';

type Parsed = { audioCodec?: string; videoCodec?: string; hasAudio: boolean };
const streams = new WeakMap<HTMLVideoElement, Parsed>();

/** Demuxed tracks are useful on TVs without audio counters. They cannot
 * establish that samples reached a decoder, let alone a physical speaker. */
export function hlsStreams(video: HTMLVideoElement) {
  return streams.get(video);
}

/** Use the same transport, demuxer and decoders for preflight and playback.
 * The handle is available immediately, even while the chunk is loading. */
export function openHls(
  video: HTMLVideoElement,
  url: string,
  startSeconds: number,
  failed: (reason: 'unsupported' | 'load') => void,
  onProbeAudio?: () => void
): { destroy(): void } | null {
  if (video.canPlayType(HLS)) {
    video.src = url;
    return null;
  }

  let closed = false;
  let active: { destroy(): void } | undefined;
  void import('hls.js/light')
    .then(({ default: Hls }) => {
      if (closed) return;
      if (!Hls.isSupported()) return failed('unsupported');
      const hls = new Hls({
        startPosition: startSeconds,
        ...(onProbeAudio && { maxBufferLength: 6, maxMaxBufferLength: 12 }),
      });
      active = hls;
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (
          !closed &&
          (data.fatal ||
            (onProbeAudio &&
              data.details === Hls.ErrorDetails.FRAG_PARSING_ERROR))
        )
          failed('load');
      });
      hls.on(Hls.Events.BUFFER_CODECS, (_, tracks) => {
        if (closed) return;
        // hls.js may announce audio and video in separate events.
        const old = streams.get(video);
        streams.set(video, {
          audioCodec: tracks.audio?.codec ?? old?.audioCodec,
          videoCodec: tracks.video?.codec ?? old?.videoCodec,
          hasAudio: !!tracks.audio || !!old?.hasAudio,
        });
        if (tracks.audio) onProbeAudio?.();
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    })
    .catch(() => {
      if (!closed) failed('load');
    });

  return {
    destroy() {
      closed = true;
      streams.delete(video);
      active?.destroy();
    },
  };
}
