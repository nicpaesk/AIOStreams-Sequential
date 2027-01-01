import React from 'react';
import { t } from '@lingui/core/macro';
import { toast } from 'sonner';
import { useLatest } from '@/hooks/use-latest';
import { useSession } from '@/lib/jellyfin/session';
import type { MediaStream, SourceInfo } from '@/lib/jellyfin/types';
import { settings, useSetting } from '@/lib/settings';
import { indexForTrack } from '@/lib/remote/tracks';
import { trackLabel, type PlayerController, type Track } from './controller';
import { audioFix, missingAudio, subtitleKind } from './compatibility-policy';
import { useCapabilities } from './use-capabilities';

export interface Repair {
  id?: string;
  mode: string;
  stereo?: boolean;
  audio?: number;
  at: number;
  paused: boolean;
  rate: number;
  audioId?: string | null;
  subtitleId?: string | null;
}

type Answer =
  | { id: string; stereo: boolean; toneMapped: boolean }
  | { text: string };
const path = (id: string) => '/Videos/Compatibility/' + id;
export const manifest = (id: string) => path(id) + '/index.m3u8';

/** The parent survives a change of rendition. Release the old job on a
 * switch, exit or page close. A long pause should still be resumable. */
export function useRepairSession() {
  const { client } = useSession();
  const [repair, setRepair] = React.useState<Repair>();
  const id = repair?.id;
  React.useEffect(() => {
    if (!id) return;
    const stop = () =>
      void client
        .request('DELETE', path(id), { keepalive: true })
        .catch(() => {});
    const hide = (e: PageTransitionEvent) => {
      if (!e.persisted) stop();
    };
    window.addEventListener('pagehide', hide);
    const timer = setInterval(
      () => void client.request('POST', path(id)).catch(() => {}),
      45_000
    );
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', hide);
      stop();
    };
  }, [client, id]);
  return [repair, setRepair] as const;
}

export function useRepair(
  itemId: string,
  source: SourceInfo,
  player: PlayerController,
  video: React.RefObject<HTMLVideoElement | null>,
  eligible: boolean,
  repair: Repair | undefined,
  change: (next: Repair) => void
): PlayerController['fixPlayback'] {
  const { client } = useSession();
  const [setting] = useSetting(settings.player.compatibility);
  const enabled =
    eligible &&
    !!source.aiostreams?.compatibility &&
    !!source.Id &&
    !source.IsInfiniteStream &&
    setting !== 'off';
  const endpoint = '/Items/' + encodeURIComponent(itemId) + '/Compatibility';
  const [inspected, setInspected] = React.useState<MediaStream[]>();
  const needsTracks =
    enabled && source.aiostreams?.mediaInfoQuality !== 'probe';
  React.useEffect(() => {
    if (!needsTracks) return;
    const controller = new AbortController();
    void client
      .request<MediaStream[]>('POST', endpoint, {
        signal: controller.signal,
        body: { MediaSourceId: source.Id, mode: 'inspect' },
      })
      .then((tracks) => {
        if (!controller.signal.aborted && tracks?.length) setInspected(tracks);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [needsTracks, client, endpoint, source.Id]);
  const checked: SourceInfo =
    inspected && source.aiostreams
      ? {
          ...source,
          MediaStreams: inspected,
          aiostreams: { ...source.aiostreams, mediaInfoQuality: 'probe' },
        }
      : source;
  const automatic =
    enabled && setting === 'auto' && !repair && !!player.htmlVideo;
  const caps = useCapabilities(automatic, !!player.htmlVideo);
  const prediction = automatic ? audioFix(checked, caps) : undefined;
  const current = useLatest(player);
  const pending = React.useRef<AbortController | null>(null);
  const attempted = React.useRef(false);
  const streams = checked.MediaStreams ?? [];
  const audio = streams.filter((s) => s.Type === 'Audio' && !s.IsExternal);
  const picture = streams.find((s) => s.Type === 'Video');
  const subtitles = streams.filter(
    (s) => s.Type === 'Subtitle' && !s.IsExternal
  );
  const busy = React.useRef<string | number | undefined>(undefined);
  React.useEffect(
    () => () => {
      pending.current?.abort();
      if (busy.current !== undefined) toast.dismiss(busy.current);
    },
    []
  );
  const run = useLatest(async (id: string, detected?: string) => {
    if (pending.current || (!enabled && id !== 'original')) return;
    attempted.current = true;
    const original = current.current;
    const index = indexForTrack(
      streams,
      original.audioTracks,
      'audio',
      original.state.audio
    );
    const selected = index ?? source.DefaultAudioStreamIndex;
    const at =
      selected == null ? -1 : audio.findIndex((s) => s.Index === selected);
    const chosen = repair?.id ? repair.audio : at < 0 ? undefined : at;
    const resume = () => {
      const { state, playhead } = current.current;
      return {
        at: playhead.positionMs,
        paused: state.paused && !state.error,
        rate: state.rate,
        audioId: repair?.id ? repair.audioId : state.audio,
        subtitleId: repair?.mode.startsWith('sub:')
          ? repair.subtitleId
          : state.loaded
            ? state.subtitle
            : undefined,
      };
    };
    if (id === 'original') {
      change({ ...resume(), mode: id });
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    // Keep an earlier picture fix when the user also needs stereo.
    const mode =
      id === 'both'
        ? 'video'
        : id === 'audio' && repair?.id && repair.mode !== 'remux'
          ? repair.mode
          : id;
    const sub = mode.startsWith('sub:');
    if (!detected) busy.current = toast.loading(t`Preparing playback…`);
    try {
      const answer = await client.request<Answer>('POST', endpoint, {
        signal: controller.signal,
        body: {
          MediaSourceId: source.Id,
          mode: sub ? 'subtitle' : mode,
          audio: chosen,
          startMs: Math.round(original.playhead.positionMs),
          subtitle: sub ? Number(mode.slice(4)) : undefined,
          stereo: !!repair?.stereo || id === 'audio' || id === 'both',
          automatic: detected,
        },
      });
      if (controller.signal.aborted) return;
      if ('text' in answer) {
        const files = current.current.subtitleFiles;
        if (!files) throw new Error();
        await files.add(
          new File([answer.text], 'Compatible.vtt', { type: 'text/vtt' })
        );
        return;
      }
      // A late local decode takes precedence over an earlier prediction.
      if (
        detected &&
        !missingAudio(video.current, !!current.current.state.decodeFailure)
      ) {
        void client.request('DELETE', path(answer.id)).catch(() => {});
        return;
      }
      change({
        ...resume(),
        mode,
        id: answer.id,
        audio: chosen,
        stereo: answer.stereo,
      });
      if (detected)
        toast.info(
          t`Using stereo audio. Choose Fix playback to restore the original.`
        );
      else if (answer.toneMapped)
        toast.info(t`Playing in SDR at the original resolution.`);
    } catch {
      if (!controller.signal.aborted && !detected)
        toast.error(t`This fix is unavailable. Try another version.`);
    } finally {
      pending.current = null;
      if (busy.current !== undefined) toast.dismiss(busy.current);
      busy.current = undefined;
    }
  });

  // One attempt per original play, after a real failure or sustained playback
  // with no audio decoded. Network errors, buffering and unknowns do not count.
  const { started, paused, waiting, decodeFailure, error, muted, volume } =
    player.state;
  React.useEffect(() => {
    if (!prediction || attempted.current) return;
    if (
      !decodeFailure &&
      (!started || paused || waiting || error || muted || volume === 0)
    )
      return;
    const timer = setTimeout(
      () => {
        if (!attempted.current && missingAudio(video.current, !!decodeFailure))
          void run.current('audio', prediction);
      },
      decodeFailure ? 0 : 3000
    );
    return () => clearTimeout(timer);
  }, [
    prediction,
    started,
    paused,
    waiting,
    decodeFailure,
    error,
    muted,
    volume,
    video,
    run,
  ]);

  if (!enabled && !repair?.id) return;
  const options: Track[] = [];
  if (repair?.id)
    options.push({ id: 'original', label: t`Restore original playback` });
  if (enabled) {
    if (!repair?.stereo)
      options.push({
        id: 'audio',
        label: t`Fix audio`,
        detail: t`Play this audio track in stereo`,
      });
    if (!repair?.id)
      options.push({
        id: 'remux',
        label: t`Try a different container`,
        detail: t`Keep the original video and audio`,
      });
    const hdr = picture?.VideoRange === 'HDR';
    if (picture?.DvProfile !== 5) {
      if (hdr || checked.aiostreams?.mediaInfoQuality !== 'probe')
        options.push({
          id: 'colours',
          label: error ? t`Fix HDR video` : t`Fix washed-out colours`,
          detail: t`Convert HDR to SDR at the same resolution`,
        });
      if (error && !repair?.stereo)
        options.push({
          id: 'both',
          label: t`Fix audio and video`,
          detail: t`H.264 video with stereo audio`,
        });
      if (!hdr)
        options.push({
          id: 'video',
          label: t`Fix video`,
          detail: t`Convert to H.264 at the same resolution`,
        });
    }
    if (checked.aiostreams?.mediaInfoQuality === 'probe')
      subtitles.forEach((s, i) => {
        const kind = subtitleKind(s.Codec);
        if (
          !kind ||
          (kind === 'text' &&
            (!player.subtitleFiles || repair?.mode.startsWith('sub:'))) ||
          (kind === 'picture' && picture?.DvProfile === 5)
        )
          return;
        const name = trackLabel(s, i + 1);
        options.push({
          id: 'sub:' + i,
          label: t`Fix subtitles · ${name}`,
          detail:
            kind === 'picture'
              ? hdr
                ? t`Burn into the video in SDR`
                : t`Burn into the video for this play`
              : t`Use plain text without re-encoding video`,
        });
      });
  }
  return {
    options,
    active: repair?.id ? repair.mode : null,
    run: (id) => void run.current(id),
  };
}
