import type { MediaInfoRecord } from '@aiostreams/core';

export const SEGMENT_SECONDS = 6;
export const MAX_SECONDS = 24 * 60 * 60;
const MODES = ['remux', 'audio', 'video', 'colours', 'subtitle'] as const;
type Mode = (typeof MODES)[number];
export interface Fix {
  mode: Mode;
  /** Ordinals within each track type, never raw FFmpeg arguments. */
  audio?: number;
  subtitle?: number;
  stereo?: boolean;
  burn?: boolean;
  allowToneMap?: boolean;
  audioCodec?: string;
  subtitleCodec?: string;
  /** Optional plain text alongside an A/V repair, never a request to burn. */
  sidecar?: number;
  sidecarCodec?: string;
  /** A prediction made by the browser must agree with the actual audio. */
  automatic?: string;
}

export function readFix(body: Record<string, unknown>): Fix | undefined {
  const {
    mode,
    audio,
    subtitle,
    stereo,
    automatic,
    burn,
    allowToneMap,
    audioCodec,
    subtitleCodec,
    sidecar,
    sidecarCodec,
  } = body;
  const ordinal = (n: unknown) =>
    typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 256;
  const codec = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-z0-9_]{1,48}$/.test(value);
  if (
    !MODES.some((m) => m === mode) ||
    (audio !== undefined && !ordinal(audio)) ||
    (mode === 'subtitle'
      ? !ordinal(subtitle) || typeof burn !== 'boolean'
      : subtitle !== undefined ||
        burn !== undefined ||
        subtitleCodec !== undefined) ||
    (audioCodec !== undefined && !codec(audioCodec)) ||
    (subtitleCodec !== undefined && !codec(subtitleCodec)) ||
    (sidecar === undefined
      ? sidecarCodec !== undefined
      : mode === 'subtitle' || !ordinal(sidecar) || !codec(sidecarCodec)) ||
    (stereo !== undefined && typeof stereo !== 'boolean') ||
    (allowToneMap !== undefined && typeof allowToneMap !== 'boolean') ||
    (automatic !== undefined &&
      (mode !== 'audio' ||
        typeof automatic !== 'string' ||
        !/^(?:ac3|eac3|dts|truehd)$/.test(automatic)))
  )
    return;
  return {
    mode: mode as Mode,
    audio: audio as number | undefined,
    subtitle: subtitle as number | undefined,
    stereo,
    automatic,
    allowToneMap,
    burn: burn as boolean | undefined,
    audioCodec,
    subtitleCodec,
    sidecar: sidecar as number | undefined,
    sidecarCodec: sidecarCodec as string | undefined,
  };
}

export interface Plan {
  duration: number;
  video: number;
  audio?: number;
  picture?: number;
  text?: number;
  sidecar?: { ordinal: number; index: number; codec: string };
  encode: boolean;
  stereo: boolean;
  toneMap: boolean;
  width?: number;
  height?: number;
  channels?: number;
}

const TEXT_CODEC = /^(?:ass|ssa|subrip|srt|mov_text|webvtt|text)$/;

export function planFor(info: MediaInfoRecord, fix: Fix): Plan | undefined {
  const video = info.tracks.find((t) => t.type === 'video');
  const sounds = info.tracks.filter((t) => t.type === 'audio');
  const sound =
    fix.audio === undefined
      ? (sounds.find((t) => t.default) ?? sounds[0])
      : sounds[fix.audio];
  const duration = video?.duration ?? info.duration;
  if (
    !video ||
    !duration ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > MAX_SECONDS ||
    (fix.audio !== undefined && !sound) ||
    (fix.audioCodec && fix.audioCodec !== sound?.codec)
  )
    return;
  const hdr =
    video.colorTransfer === 'smpte2084' ||
    video.colorTransfer === 'arib-std-b67';
  if (fix.mode === 'colours' && !hdr) return;
  if (
    fix.automatic &&
    (sounds.length !== 1 ||
      sound?.codec !== fix.automatic ||
      video.codec !== 'h264' ||
      hdr ||
      (video.bitDepth ?? 8) > 8)
  )
    return;
  const plan: Plan = {
    duration,
    video: video.index,
    audio: sound?.index,
    width: video.width,
    height: video.height,
    channels: sound?.channels,
    stereo: fix.mode === 'audio' || !!fix.stereo,
    encode: fix.mode === 'video' || fix.mode === 'colours',
    toneMap: false,
  };
  if (fix.mode === 'subtitle') {
    const sub = info.tracks.filter((t) => t.type === 'subtitle')[fix.subtitle!];
    if (!sub?.codec || (fix.subtitleCodec && fix.subtitleCodec !== sub.codec))
      return;
    if (/^(?:hdmv_pgs_subtitle|dvd_subtitle|dvb_subtitle)$/.test(sub.codec)) {
      if (
        fix.burn !== true ||
        !Number.isSafeInteger(video.width) ||
        !Number.isSafeInteger(video.height) ||
        !video.width ||
        !video.height
      )
        return;
      plan.picture = sub.index;
      plan.encode = true;
    } else if (TEXT_CODEC.test(sub.codec)) {
      if (fix.burn !== false || fix.stereo) return;
      plan.text = sub.index;
      return plan;
    } else return;
  } else if (fix.sidecar !== undefined) {
    const sub = info.tracks.filter((t) => t.type === 'subtitle')[fix.sidecar];
    if (
      sub?.codec &&
      sub.codec === fix.sidecarCodec &&
      TEXT_CODEC.test(sub.codec)
    )
      plan.sidecar = {
        ordinal: fix.sidecar,
        index: sub.index,
        codec: sub.codec,
      };
  }
  if (plan.stereo && !sound) return;
  // The client loads MPEG-TS containing AVC + optional AAC. A request to
  // repair one track cannot silently change the other one.
  if (
    !plan.stereo &&
    sound &&
    (sound.codec !== 'aac' ||
      (sound.profile && !['LC', 'HE-AAC', 'HE-AACv2'].includes(sound.profile)))
  )
    return;
  if (
    !plan.encode &&
    (video.codec !== 'h264' ||
      (video.bitDepth ?? 8) > 8 ||
      (video.pixelFormat && !/^yuvj?420p$/.test(video.pixelFormat)) ||
      hdr)
  )
    return;
  // Do not guess missing matrix/primaries or process a Dolby Vision signal
  // without a compatible HDR10 base layer.
  if (
    video.dvProfile !== undefined &&
    (!hdr || video.dvProfile === 5 || video.dvCompatibilityId !== 1)
  )
    return;
  if (hdr && fix.mode !== 'colours' && !fix.allowToneMap) return;
  if (
    hdr &&
    (video.colorPrimaries !== 'bt2020' || video.colorSpace !== 'bt2020nc')
  )
    return;
  if (!hdr && (video.hdr10Plus || video.hdr?.length)) return;
  plan.toneMap = plan.encode && hdr;
  return plan;
}

export const TONE_MAP_FILTER =
  'zscale=t=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,';

export function inputArgs(url: string) {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-protocol_whitelist',
    'http,tcp',
    '-format_whitelist',
    'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,asf,flv,ogg',
    '-i',
    url,
  ];
}

// Timeline includes the exclusive end. The same cuts drive the VOD playlist,
// seek lookup and muxer. Each copy cut must actually be a sync sample.
export function cutsFor(duration: number, keys?: readonly number[]) {
  const cuts = [0];
  if (keys) {
    if (
      !keys.length ||
      !Number.isFinite(keys[0]) ||
      keys[0] < 0 ||
      keys[0] > 0.25
    )
      throw new Error('Missing opening keyframe');
    for (let i = 1; i < keys.length; i++) {
      const time = keys[i] - keys[0];
      if (
        !Number.isFinite(time) ||
        keys[i] <= keys[i - 1] ||
        time > duration + 0.1
      )
        throw new Error('Invalid video index');
      if (
        time >= cuts.at(-1)! + SEGMENT_SECONDS - 0.001 &&
        time < duration - 0.1
      )
        cuts.push(time);
    }
  } else {
    for (let t = SEGMENT_SECONDS; t < duration - 0.1; t += SEGMENT_SECONDS)
      cuts.push(t);
  }
  cuts.push(duration);
  if (cuts.some((t, i) => i > 0 && t - cuts[i - 1] > 30))
    throw new Error('Sparse video index');
  return cuts;
}
export function hlsArgs(
  url: string,
  p: Plan,
  first: number,
  cuts = cutsFor(p.duration)
): string[] {
  // A small positive offset avoids landing in the preceding GOP when the
  // container's start time differs from the first video PTS by an audio frame.
  const seek = cuts[first] + (first && !p.encode ? 0.25 : 0);
  const args = [
    ...(first
      ? ['-ss', String(seek), ...(!p.encode ? ['-noaccurate_seek'] : [])]
      : []),
    ...inputArgs(url),
    '-progress',
    'pipe:1',
    '-nostats',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
  ];
  // With encoded video the demuxer can return seconds of preroll before the
  // requested frame. Trim copied audio at the output as well.
  if (first && p.encode) args.push('-ss', '0');
  const filter = (p.toneMap ? TONE_MAP_FILTER : '') + 'format=yuv420p';
  if (p.picture !== undefined) {
    args.push(
      '-filter_complex',
      '[0:' +
        p.video +
        ']' +
        filter +
        '[base];[0:' +
        p.picture +
        ']scale=' +
        p.width +
        ':' +
        p.height +
        ':flags=bilinear[sub];[base][sub]overlay=eof_action=pass[v]',
      '-map',
      '[v]'
    );
  } else {
    args.push('-map', '0:' + p.video);
    if (p.encode) args.push('-vf', filter);
  }
  if (p.audio !== undefined) args.push('-map', '0:' + p.audio);
  if (p.encode) {
    args.push(
      '-c:v',
      'libx264',
      '-threads',
      '4',
      '-preset',
      'veryfast',
      '-crf',
      '19',
      '-pix_fmt',
      'yuv420p',
      '-force_key_frames',
      'expr:gte(t,n_forced*' + SEGMENT_SECONDS + ')',
      '-sc_threshold',
      '0'
    );
    if (p.toneMap)
      args.push(
        '-color_primaries',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_trc',
        'bt709'
      );
  } else {
    args.push('-c:v', 'copy');
  }
  if (p.stereo) args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
  else args.push('-c:a', 'copy');
  // Use the segment muxer's CSV as a completion journal. It closes each
  // segment before publishing its line. Never serve a file based on stat alone.
  const offsets = cuts
    .slice(first + 1, -1)
    .map((time) => (time - cuts[first]).toFixed(4));
  return args.concat(
    '-avoid_negative_ts',
    'disabled',
    '-f',
    'segment',
    '-segment_format',
    'mpegts',
    '-segment_format_options',
    'avoid_negative_ts=disabled:output_ts_offset=' + seek,
    ...(offsets.length
      ? [
          '-segment_times',
          offsets.join(','),
          '-segment_time_delta',
          p.encode ? '0.05' : '0.001',
        ]
      : ['-segment_time', String(MAX_SECONDS)]),
    '-segment_start_number',
    String(first),
    '-segment_list',
    'complete.csv',
    '%d.ts',
    // Same demuxer as the selected A/V tracks. The separate SRT output
    // terminates each cue (WebVTT only separates adjacent cues). Restore
    // the exact input seek offset including the copy worker's GOP nudge.
    ...(p.sidecar
      ? [
          '-map',
          '0:' + p.sidecar.index,
          '-c:s',
          'srt',
          '-map_metadata',
          '-1',
          '-map_chapters',
          '-1',
          '-avoid_negative_ts',
          'disabled',
          '-output_ts_offset',
          String(seek),
          '-flush_packets',
          '1',
          '-f',
          'srt',
          'pipe:3',
        ]
      : [])
  );
}

export function segmentCount(duration: number) {
  return Math.max(1, Math.ceil((duration - 0.1) / SEGMENT_SECONDS));
}

export function playlist(duration: number, cuts = cutsFor(duration)) {
  const lengths = cuts.slice(1).map((t, i) => t - cuts[i]);
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-TARGETDURATION:' + Math.ceil(Math.max(...lengths)),
    '#EXT-X-MEDIA-SEQUENCE:0',
  ];
  for (const [i, length] of lengths.entries()) {
    lines.push('#EXTINF:' + length.toFixed(4) + ',', i + '.ts');
  }
  return [...lines, '#EXT-X-ENDLIST', ''].join('\n');
}
