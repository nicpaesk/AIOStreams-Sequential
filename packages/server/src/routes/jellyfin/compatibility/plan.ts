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
  /** A prediction made by the browser must agree with the actual audio. */
  automatic?: string;
}

export function readFix(body: Record<string, unknown>): Fix | undefined {
  const { mode, audio, subtitle, stereo, automatic } = body;
  const ordinal = (n: unknown) =>
    typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 256;
  if (
    !MODES.some((m) => m === mode) ||
    (audio !== undefined && !ordinal(audio)) ||
    (mode === 'subtitle' ? !ordinal(subtitle) : subtitle !== undefined) ||
    (stereo !== undefined && typeof stereo !== 'boolean') ||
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
  };
}

export interface Plan {
  duration: number;
  video: number;
  audio?: number;
  picture?: number;
  text?: number;
  encode: boolean;
  stereo: boolean;
  toneMap: boolean;
  hevc: boolean;
}

export function planFor(info: MediaInfoRecord, fix: Fix): Plan | undefined {
  const video = info.tracks.find((t) => t.type === 'video');
  const sounds = info.tracks.filter((t) => t.type === 'audio');
  const sound =
    fix.audio === undefined
      ? (sounds.find((t) => t.default) ?? sounds[0])
      : sounds[fix.audio];
  const duration = info.duration;
  if (
    !video ||
    !duration ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > MAX_SECONDS ||
    (fix.audio !== undefined && !sound)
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
    hevc: video.codec === 'hevc',
    stereo: fix.mode === 'audio' || !!fix.stereo,
    encode: fix.mode === 'video' || fix.mode === 'colours',
    toneMap: false,
  };
  if (fix.mode === 'subtitle') {
    const sub = info.tracks.filter((t) => t.type === 'subtitle')[fix.subtitle!];
    if (!sub?.codec) return;
    if (/^(?:hdmv_pgs_subtitle|dvd_subtitle|dvb_subtitle)$/.test(sub.codec)) {
      plan.picture = sub.index;
      plan.encode = true;
    } else if (
      /^(?:ass|ssa|subrip|srt|mov_text|webvtt|text)$/.test(sub.codec)
    ) {
      plan.text = sub.index;
      return plan;
    } else return;
  }
  if (plan.stereo && !sound) return;
  // MPEG-TS cannot carry arbitrary video (for example AV1) for these players.
  if (
    !plan.encode &&
    !['h264', 'hevc', 'mpeg2video'].includes(video.codec ?? '')
  )
    return;
  // A Dolby Vision profile 5 signal cannot be treated as an HDR10 base layer.
  if (plan.encode && video.dvProfile === 5) return;
  plan.toneMap = plan.encode && hdr;
  return plan;
}

// No quality ladder, input height cap, scale filter or video bitrate target.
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

export function hlsArgs(url: string, p: Plan, first: number): string[] {
  const seconds = String(first * SEGMENT_SECONDS);
  const args = [
    ...(first ? ['-ss', seconds] : []),
    ...inputArgs(url),
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
  ];
  // Input seeking may land on the preceding keyframe. Drop negative
  // timestamps before segmenting so a seek cannot shift the timeline.
  if (first && !p.encode) args.push('-ss', '0', '-copyinkf');
  const colour =
    'zscale=t=linear:npl=100,format=gbrpf32le,tonemap=tonemap=hable:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,';
  const filter = (p.toneMap ? colour : '') + 'format=yuv420p';
  if (p.picture !== undefined) {
    args.push(
      '-filter_complex',
      '[0:' +
        p.video +
        ']' +
        filter +
        '[base];[base][0:' +
        p.picture +
        ']overlay=eof_action=pass[v]',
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
    if (p.hevc) args.push('-tag:v', 'hvc1');
  }
  if (p.stereo) args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
  else args.push('-c:a', 'copy');
  return args.concat(
    '-output_ts_offset',
    seconds,
    '-f',
    'hls',
    '-hls_time',
    String(SEGMENT_SECONDS),
    '-hls_list_size',
    '0',
    '-start_number',
    String(first),
    '-hls_flags',
    p.encode ? 'temp_file' : 'temp_file+split_by_time',
    '-hls_segment_filename',
    '%d.ts',
    'index.m3u8'
  );
}

// Container padding can extend a file by a few audio samples past a cut.
export function segmentCount(duration: number) {
  return Math.max(1, Math.ceil((duration - 0.1) / SEGMENT_SECONDS));
}

export function playlist(duration: number) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-TARGETDURATION:' + SEGMENT_SECONDS,
    '#EXT-X-MEDIA-SEQUENCE:0',
  ];
  const count = segmentCount(duration);
  for (let i = 0; i < count; i++) {
    const length =
      i === count - 1 ? duration - i * SEGMENT_SECONDS : SEGMENT_SECONDS;
    lines.push('#EXTINF:' + length.toFixed(4) + ',', i + '.ts');
  }
  return [...lines, '#EXT-X-ENDLIST', ''].join('\n');
}
