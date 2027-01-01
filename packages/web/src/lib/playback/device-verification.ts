/** Coarse per-play facts. No device name, speaker ID, URI, account or history. */
export interface PlaybackSignals {
  engine: 'html' | 'webgpu' | 'avplay' | 'mpv' | 'exoplayer' | 'native';
  /** Undefined means the engine cannot say. */
  hasVideo?: boolean;
  hasAudio?: boolean;
  renderedFrames?: number;
  /** Reported by the decoder itself when the UI uses an interpolated clock. */
  positionMs?: number;
  audioCodec?: string;
  videoCodec?: string;
  width?: number;
  height?: number;
  dynamicRange?: string;
  displayHdr?: boolean;
  /** A non-default route was explicitly selected. Never retain the ID. */
  customAudioOutput?: boolean;
  channels?: number;
  outputChannels?: number;
  outputCodec?: string;
  passthrough?: boolean;
}

export type DeviceReadout = {
  playbackSignals?(): PlaybackSignals | Promise<PlaybackSignals>;
  onOutputChange?(refresh: () => void): () => void;
};

type RouteVideo = HTMLVideoElement & {
  webkitCurrentPlaybackTargetIsWireless?: boolean;
};

/** A remote receiver can have different decoders and an unrelated output route. */
export function playingRemotely(video: RouteVideo | null) {
  return (
    video?.webkitCurrentPlaybackTargetIsWireless === true ||
    video?.remote?.state === 'connected' ||
    video?.remote?.state === 'connecting'
  );
}

export function listenForOutputChanges(
  el: HTMLVideoElement | null,
  refresh: () => void
) {
  // No getUserMedia, enumerateDevices, requestPermission or speaker selection.
  const devices = navigator.mediaDevices;
  const screen = window.matchMedia?.('(dynamic-range: high)');
  const events: [EventTarget | null | undefined, string][] = [
    [window, 'pageshow'],
    [document, 'visibilitychange'],
    [devices, 'devicechange'],
    [screen, 'change'],
    [el, 'webkitcurrentplaybacktargetiswirelesschanged'],
    [el, 'sinkchange'],
    [el, 'enterpictureinpicture'],
    [el, 'leavepictureinpicture'],
    [el?.remote, 'connecting'],
    [el?.remote, 'connect'],
    [el?.remote, 'disconnect'],
  ];
  for (const [target, event] of events)
    target?.addEventListener?.(event, refresh);
  return () => {
    for (const [target, event] of events)
      target?.removeEventListener?.(event, refresh);
  };
}

/** Read just the observable parts of this element. A listed track is weaker
 * evidence than the advancing byte count required by automatic preflight. */
export function htmlSignals(
  video: HTMLVideoElement & {
    webkitAudioDecodedByteCount?: number;
    mozHasAudio?: boolean;
    audioTracks?: ArrayLike<{ enabled: boolean }>;
  },
  parsed?: Pick<PlaybackSignals, 'audioCodec' | 'videoCodec' | 'hasAudio'>
): PlaybackSignals {
  const quality = video.getVideoPlaybackQuality?.();
  const screen = window.matchMedia?.('(dynamic-range: high)');
  return {
    ...parsed,
    engine: 'html',
    hasAudio:
      typeof video.webkitAudioDecodedByteCount === 'number'
        ? video.webkitAudioDecodedByteCount > 0
        : (video.mozHasAudio ??
          (video.audioTracks
            ? Array.from(video.audioTracks).some((track) => track.enabled)
            : parsed?.hasAudio)),
    hasVideo: video.videoWidth > 0 && video.videoHeight > 0,
    width: video.videoWidth,
    height: video.videoHeight,
    renderedFrames: quality
      ? quality.totalVideoFrames - quality.droppedVideoFrames
      : undefined,
    displayHdr: screen?.media === 'not all' ? undefined : screen?.matches,
    customAudioOutput:
      typeof video.sinkId === 'string' ? !!video.sinkId : undefined,
  };
}

/** A successful native load or a track list on its own doesn't prove playback.
 * Check advancement after startup and allow time for late audio selection.
 * Unsupported counters stay unknown, never a new reason to transcode. */
export function observeNative(expectAudio: boolean) {
  let first:
    | { position: number; frames?: number; engine: PlaybackSignals['engine'] }
    | undefined;
  return (playhead: number, sample: PlaybackSignals) => {
    const position = sample.positionMs ?? playhead;
    if (!Number.isFinite(position) || position < 0) return 'waiting';
    const frames = sample.renderedFrames;
    if (
      !first ||
      first.engine !== sample.engine ||
      position < first.position ||
      (frames !== undefined &&
        first.frames !== undefined &&
        frames < first.frames)
    ) {
      first = { position, frames, engine: sample.engine };
      return 'waiting';
    }
    const elapsed = position - first.position;
    if (elapsed < 500) return 'waiting';
    const video =
      sample.hasVideo !== false &&
      (frames === undefined || frames > (first.frames ?? 0));
    if (!video || (expectAudio && sample.hasAudio === false))
      return elapsed < 3000 ? 'waiting' : 'failed';
    return sample.hasVideo === undefined ||
      (expectAudio && sample.hasAudio === undefined)
      ? 'inconclusive'
      : 'ready';
  };
}

/** Android's existing Media3 statistics bridge. Output describes what actually
 * leaves the decoder, which can differ from the selected input stream. */
export function exoSignals(stats: Record<string, unknown>): PlaybackSignals {
  const num = (k: string) => {
    const n = stats[k];
    return typeof n === 'number' && Number.isFinite(n) && n >= 0
      ? n
      : undefined;
  };
  const str = (k: string) =>
    typeof stats[k] === 'string' ? stats[k] : undefined;
  const audioCodec = str('audioMime');
  const videoCodec = str('videoMime');
  const outputCodec = str('outputMime');
  const transfer = num('colorTransfer');
  return {
    engine: 'exoplayer',
    videoCodec,
    audioCodec,
    outputCodec,
    renderedFrames: num('renderedFrames'),
    width: num('width'),
    height: num('height'),
    channels: num('channels'),
    outputChannels: num('outputChannels'),
    displayHdr: Array.isArray(stats.hdrTypes)
      ? stats.hdrTypes.length > 0
      : undefined,
    dynamicRange: transfer === 6 ? 'pq' : transfer === 7 ? 'hlg' : undefined,
    hasVideo: videoCodec ? true : undefined,
    hasAudio: audioCodec || outputCodec ? true : undefined,
  };
}
