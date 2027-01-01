import type { MediaStream, SourceInfo } from '@/lib/jellyfin/types';

export type Support = 'yes' | 'no' | 'unknown';
export type Capabilities = {
  /** 'other' includes native players, TV bridges and WebGPU with its own decoders. */
  engine: 'browser' | 'other';
  hdr: boolean | undefined;
  codecs: Record<string, Support>;
  hls: boolean;
};

/* eslint-disable lingui/no-unlocalized-strings -- Media MIME types and codec identifiers. */
const audioTypes: Record<string, string[]> = {
  aac: ['audio/mp4; codecs="mp4a.40.2"'],
  ac3: ['audio/mp4; codecs="ac-3"', 'audio/ac3'],
  eac3: ['audio/mp4; codecs="ec-3"', 'audio/eac3'],
  dts: ['audio/mp4; codecs="dtsc"', 'audio/vnd.dts'],
  truehd: ['audio/mp4; codecs="mlpa"', 'audio/true-hd'],
  opus: ['audio/webm; codecs="opus"'],
  mp3: ['audio/mpeg'],
};
const videoTypes: Record<string, string[]> = {
  h264: ['video/mp4; codecs="avc1.640028"'],
  hevc: [
    'video/mp4; codecs="hvc1.1.6.L120.90"',
    'video/mp4; codecs="hev1.1.6.L120.90"',
  ],
  av1: ['video/mp4; codecs="av01.0.08M.08"'],
  vp9: ['video/webm; codecs="vp9"'],
};

// Query the running browser. A missing API, rejected query or an engine with
// its own decoders never counts as proof that a file needs conversion.
export async function inspectPlayer(other: boolean): Promise<Capabilities> {
  const hdr = window.matchMedia?.('(dynamic-range: high)').matches;
  const caps: Capabilities = {
    engine: other ? 'other' : 'browser',
    hdr,
    codecs: {},
    hls: false,
  };
  if (other) return caps;
  const media = document.createElement('video');
  const accepts = (type: string) =>
    !!media.canPlayType(type) ||
    (typeof MediaSource !== 'undefined' &&
      !!MediaSource.isTypeSupported?.(type));
  caps.hls =
    !!media.canPlayType('application/vnd.apple.mpegurl') ||
    (typeof MediaSource !== 'undefined' &&
      !!MediaSource.isTypeSupported?.(
        'video/mp4; codecs="avc1.42E01E,mp4a.40.2"'
      ));
  /* eslint-enable lingui/no-unlocalized-strings */
  const check = async (contentType: string): Promise<Support> => {
    try {
      if (accepts(contentType)) return 'yes';
      const config: MediaDecodingConfiguration = contentType.startsWith(
        'audio/'
      )
        ? {
            type: 'file',
            audio: {
              contentType,
              channels: '2',
              bitrate: 192000,
              samplerate: 48000,
            },
          }
        : {
            type: 'file',
            video: {
              contentType,
              width: 1920,
              height: 1080,
              framerate: 24,
              bitrate: 8000000,
            },
          };
      const answer = await navigator.mediaCapabilities?.decodingInfo(config);
      return answer?.supported === false
        ? 'no'
        : answer?.supported
          ? 'yes'
          : 'unknown';
    } catch {
      return 'unknown';
    }
  };
  await Promise.all(
    Object.entries({ ...audioTypes, ...videoTypes }).map(
      async ([name, types]) => {
        const support = await Promise.all(types.map(check));
        caps.codecs[name] = support.includes('yes')
          ? 'yes'
          : support.every((x) => x === 'no')
            ? 'no'
            : 'unknown';
      }
    )
  );
  return caps;
}

export const codecName = (raw?: string | null) => {
  const c = raw?.toLowerCase().replace(/[^a-z0-9+]/g, '') ?? '';
  const aliases: Record<string, string> = {
    dd: 'ac3',
    dolbydigital: 'ac3',
    'dd+': 'eac3',
    ddp: 'eac3',
    ec3: 'eac3',
    dca: 'dts',
    dtshd: 'dts',
    dtshdma: 'dts',
    avc: 'h264',
    x264: 'h264',
    h265: 'hevc',
    x265: 'hevc',
  };
  return aliases[c] ?? c;
};

export function hintFor(source: SourceInfo, caps?: Capabilities) {
  const tags = source.aiostreams;
  if (
    !tags ||
    caps?.engine !== 'browser' ||
    tags.torrent ||
    tags.usenet ||
    tags.ytId
  )
    return;
  const video = caps.codecs[codecName(tags.encode)];
  const audio = (tags.audioTags ?? []).map(
    (tag) => caps.codecs[codecName(tag)]
  );
  if (video === 'no') return 'video';
  if (audio.length && audio.every((a) => a === 'no')) return 'audio';
  if (video === 'yes' && audio.length && audio.every((a) => a === 'yes'))
    return 'likely';
}

/** Only substitute a listed track with a known matching language and role.
 * Titles are not standardized, so decline uncertain matches and extras. */
export function equivalentAudio(tracks: MediaStream[], at: number) {
  const selected = tracks[at];
  const lang = selected?.Language?.toLowerCase();
  if (
    !lang ||
    /^(und|mul|zxx|unknown)$/.test(lang) ||
    codecName(selected.Codec) === 'aac'
  )
    return;
  const title = (s: MediaStream) => s.Title?.trim().toLowerCase() || '';
  const specialRole = (s: MediaStream) =>
    /comment|descrip|narrat|isolated|karaoke|\b(ad|visually impaired|dub|dubbed|forced)\b/i.test(
      [s.Title, s.DisplayTitle].join(' ')
    );
  if (specialRole(selected)) return;
  const choices = tracks
    .map((track, index) => ({ track, index }))
    .filter(
      ({ track }) =>
        codecName(track.Codec) === 'aac' &&
        track.Language?.toLowerCase() === lang &&
        !!track.IsHearingImpaired === !!selected.IsHearingImpaired &&
        !!track.IsOriginal === !!selected.IsOriginal &&
        !specialRole(track) &&
        title(track) === title(selected)
    );
  return choices.length === 1 ? choices[0].index : undefined;
}

export function audioFix(source: SourceInfo, caps?: Capabilities) {
  if (
    !source.aiostreams?.compatibility ||
    source.aiostreams.compatibilityModes?.audio === false ||
    source.aiostreams.mediaInfoQuality !== 'probe' ||
    caps?.engine !== 'browser' ||
    !caps.hls ||
    caps.codecs.aac !== 'yes' ||
    caps.codecs.h264 !== 'yes'
  )
    return;
  const streams = source.MediaStreams ?? [];
  const audio = streams.filter((s) => s.Type === 'Audio' && !s.IsExternal);
  const video = streams.find((s) => s.Type === 'Video');
  if (
    audio.length !== 1 ||
    codecName(video?.Codec) !== 'h264' ||
    (video?.BitDepth ?? 8) > 8 ||
    video?.VideoRange === 'HDR'
  )
    return;
  const codec = codecName(audio[0].Codec);
  return /^(ac3|eac3|dts|truehd)$/.test(codec) && caps.codecs[codec] === 'no'
    ? codec
    : undefined;
}

export function subtitleKind(codec?: string | null) {
  const c = codecName(codec);
  if (
    /^(hdmvpgssubtitle|pgs|pgssub|dvdsubtitle|dvdsub|vobsub|dvbsubtitle)$/.test(
      c
    )
  )
    return 'picture';
  if (/^(srt|subrip|vtt|webvtt|ass|ssa|movtext|text)$/.test(c)) return 'text';
}

/** These counters aren't universal. An absent counter proves nothing. */
export function missingAudio(
  element: HTMLVideoElement | null,
  decodeFailure: boolean
) {
  if (!element) return false;
  const media = element as HTMLVideoElement & {
    webkitAudioDecodedByteCount?: number;
    mozHasAudio?: boolean;
  };
  if (!decodeFailure && (media.muted || media.volume === 0)) return false;
  if (
    (media.webkitAudioDecodedByteCount ?? 0) > 0 ||
    media.mozHasAudio === true
  )
    return false;
  return (
    decodeFailure ||
    media.mozHasAudio === false ||
    media.webkitAudioDecodedByteCount === 0
  );
}
