import React from 'react';
import { t } from '@lingui/core/macro';
import { toast } from '@/lib/toast';
import { useDeviceVerification } from './use-device-verification';
import {
  captionFile,
  firstCaptions,
  type CaptionFeed,
  type CaptionWindow,
} from './caption-feed';
import { verifyRepair } from './verify-repair';
import { useLatest } from '@/hooks/use-latest';
import { useSession } from '@/lib/jellyfin/session';
import type { MediaStream, SourceInfo } from '@/lib/jellyfin/types';
import { settings, useSetting } from '@/lib/settings';
import { indexForTrack } from '@/lib/remote/tracks';
import { trackLabel, type PlayerController, type Track } from './controller';
import {
  audioFix,
  codecName,
  equivalentAudio,
  missingAudio,
  subtitleKind,
} from './compatibility-policy';
import { useCapabilities } from './use-capabilities';

export interface Repair {
  id?: string;
  mode: string;
  stereo?: boolean;
  expectAudio?: boolean;
  automatic?: boolean;
  toneMapped?: boolean;
  audio?: number;
  at: number;
  paused: boolean;
  rate: number;
  audioId?: string | null;
  subtitleId?: string | null;
  captions?: CaptionFeed;
}

type Answer =
  | {
      id: string;
      stereo: boolean;
      toneMapped: boolean;
      hasAudio: boolean;
      sidecar?: number;
    }
  | CaptionWindow;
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
    return () => {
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
  const playKey = source.aiostreams?.compatibilityKey;
  const modes = source.aiostreams?.compatibilityModes;
  const enabled = !!(
    eligible &&
    playKey &&
    modes &&
    source.aiostreams?.compatibility &&
    source.Id &&
    !source.IsInfiniteStream &&
    setting !== 'off'
  );
  const endpoint = '/Items/' + encodeURIComponent(itemId) + '/Compatibility';
  type Inspection = Pick<
    SourceInfo,
    'MediaStreams' | 'DefaultAudioStreamIndex'
  >;
  const [inspection, setInspection] = React.useState<{
    key: string;
    data: Inspection;
  }>();
  const needsTracks =
    enabled && source.aiostreams?.mediaInfoQuality !== 'probe';
  React.useEffect(() => {
    if (!needsTracks || !playKey) return;
    const controller = new AbortController();
    void client
      .request<Inspection>('POST', endpoint, {
        signal: controller.signal,
        body: { MediaSourceId: source.Id, mode: 'inspect', playKey },
      })
      .then((data) => {
        if (!controller.signal.aborted && data?.MediaStreams?.length)
          setInspection({ key: playKey, data });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [needsTracks, client, endpoint, source.Id, playKey]);
  const checked: SourceInfo =
    needsTracks && inspection && inspection.key === playKey && source.aiostreams
      ? {
          ...source,
          ...inspection.data,
          aiostreams: { ...source.aiostreams, mediaInfoQuality: 'probe' },
        }
      : source;
  const known = checked.aiostreams?.mediaInfoQuality === 'probe';
  const device = useDeviceVerification(
    enabled,
    checked,
    player,
    video,
    repair,
    change
  );
  const supported = !!source.aiostreams?.compatibilityWindows;
  const windowed = supported && !!player.subtitleFiles?.windowed;
  const automatic =
    enabled &&
    device.allowAutomatic &&
    setting === 'auto' &&
    !repair &&
    !!player.htmlVideo;
  const caps = useCapabilities(enabled, !!player.htmlVideo);
  const prediction = automatic ? audioFix(checked, caps) : undefined;
  const current = useLatest(player);
  const pending = React.useRef<{
    controller: AbortController;
    loading?: string | number;
    automatic: boolean;
  } | null>(null);
  const attempted = React.useRef(false);
  const streams = checked.MediaStreams ?? [];
  const audio = streams.filter((s) => s.Type === 'Audio' && !s.IsExternal);
  const picture = streams.find((s) => s.Type === 'Video');
  const subtitles = streams.filter(
    (s) => s.Type === 'Subtitle' && !s.IsExternal
  );
  const {
    started,
    paused,
    waiting,
    decodeFailure,
    error,
    muted,
    volume,
    audio: audioId,
    subtitle: subtitleId,
    reconnecting,
  } = player.state;
  const mapped = indexForTrack(streams, player.audioTracks, 'audio', audioId);
  const index = mapped ?? checked.DefaultAudioStreamIndex;
  // Language alone cannot resolve a movie track and commentary in the same language.
  const ambiguous =
    known &&
    audio.length > 1 &&
    !!audioId &&
    (mapped == null ||
      (player.audioTracks.length !== audio.length &&
        !audioId.startsWith('server:') &&
        audio.filter(
          (s) => s.Language === audio.find((t) => t.Index === mapped)?.Language
        ).length !== 1));
  const at = index == null ? -1 : audio.findIndex((s) => s.Index === index);
  const chosen = repair?.id
    ? repair.audio
    : !known
      ? undefined
      : at >= 0
        ? at
        : audio.length === 1
          ? 0
          : undefined;
  const selected = chosen === undefined ? undefined : audio[chosen];
  const alternate =
    known && !ambiguous && chosen !== undefined && !repair?.id
      ? equivalentAudio(audio, chosen)
      : undefined;
  const localAlternate =
    alternate !== undefined &&
    automatic &&
    caps?.engine === 'browser' &&
    caps.codecs.aac === 'yes' &&
    caps.codecs[codecName(selected?.Codec)] === 'no' &&
    player.audioTracks.length === audio.length &&
    at >= 0 &&
    player.audioTracks[at]?.id === audioId
      ? player.audioTracks[alternate]?.id
      : undefined;

  const canTry =
    !reconnecting &&
    !muted &&
    volume !== 0 &&
    (decodeFailure || (started && !paused && !waiting && !error));
  const cancel = React.useCallback(() => {
    const old = pending.current;
    pending.current = null;
    old?.controller.abort();
    if (old?.loading !== undefined) toast.dismiss(old.loading);
  }, []);
  // Cancel stale work on a track, engine, source, preference or output change.
  React.useLayoutEffect(
    () => cancel,
    [
      cancel,
      setting,
      enabled,
      client,
      endpoint,
      playKey,
      source.Id,
      audioId,
      subtitleId,
      player.htmlVideo,
      device.revision,
      repair?.id,
    ]
  );
  React.useLayoutEffect(() => {
    if (pending.current?.automatic && (!canTry || !prediction)) cancel();
  }, [canTry, prediction, cancel]);
  React.useEffect(() => {
    if (!enabled) return;
    const screen = window.matchMedia?.('(dynamic-range: high)');
    const devices = navigator.mediaDevices;
    screen?.addEventListener?.('change', cancel);
    devices?.addEventListener?.('devicechange', cancel);
    return () => {
      screen?.removeEventListener?.('change', cancel);
      devices?.removeEventListener?.('devicechange', cancel);
    };
  }, [enabled, cancel]);

  const hdr = picture?.VideoRange === 'HDR';
  const hasAudio = !known || audio.length > 0;
  const copySound =
    known && (!hasAudio || codecName(selected?.Codec) === 'aac');
  const stereo = !!repair?.stereo || !copySound;
  const resume = () => {
    const { state, playhead } = current.current;
    return {
      at: state.loaded || !repair?.id ? playhead.positionMs : repair.at,
      paused: state.loaded
        ? state.paused && !state.error
        : (repair?.paused ?? false),
      rate: state.loaded ? state.rate : (repair?.rate ?? state.rate),
      audioId: repair?.id ? repair.audioId : state.audio,
      subtitleId: repair?.mode.startsWith('sub:')
        ? repair.subtitleId
        : state.loaded
          ? state.subtitle
          : undefined,
    };
  };

  const sourceId = source.Id;
  // PlaybackInfo is scoped to one play. Renew while watching, even if a
  // long movie is still on the original when the first fix is requested.
  React.useEffect(() => {
    if (!supported || !enabled) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      const state = current.current.state;
      if (!state.started || state.paused || state.error) return;
      void client
        .request('POST', endpoint, {
          signal: controller.signal,
          body: { MediaSourceId: sourceId, playKey, mode: 'renew' },
        })
        .catch(() => {});
    }, 15 * 60_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [supported, enabled, current, client, endpoint, sourceId, playKey]);

  const makeFeed = (id: string, ordinal: number, job?: string): CaptionFeed => {
    const track = subtitles[ordinal];
    const codec = track.Codec?.toLowerCase();
    return {
      id,
      ordinal,
      label: trackLabel(track, ordinal + 1),
      load: (position, signal, shared) =>
        client.request<CaptionWindow>('POST', endpoint, {
          signal,
          body: {
            MediaSourceId: sourceId,
            playKey,
            mode: 'subtitle',
            subtitle: ordinal,
            subtitleCodec: codec,
            burn: false,
            stereo: false,
            window: true,
            startMs: position,
            replace: shared ? job : undefined,
          },
        }),
    };
  };

  const run = useLatest(async (id: string, detected?: string) => {
    if ((!enabled && id !== 'original') || (detected && pending.current))
      return;
    cancel();
    attempted.current = true;
    if (id === 'original') {
      change({ ...resume(), mode: id });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const loading = detected
      ? undefined
      : toast.loading(t`Preparing playback…`);
    pending.current = { controller, loading, automatic: !!detected };
    const mode =
      id === 'both'
        ? 'video'
        : id === 'audio' && repair?.id && repair.mode !== 'remux'
          ? repair.mode
          : id;
    const subtitle = mode.startsWith('sub:')
      ? Number(mode.slice(4))
      : undefined;
    const sub = subtitle === undefined ? undefined : subtitles[subtitle];
    const burn = sub ? subtitleKind(sub.Codec) === 'picture' : undefined;
    const text = burn === false;
    const tracks = current.current.subtitleTracks ?? [];
    const own = tracks.filter((t) => t.origin === 'file');
    const selectedTrack = tracks.find((t) => t.id === subtitleId);
    const candidate =
      selectedTrack?.captionOrdinal ??
      (subtitleId?.startsWith('mkv:') && own.length === subtitles.length
        ? own.findIndex((t) => t.id === subtitleId)
        : -1);
    const codec = subtitles[candidate]?.Codec?.toLowerCase();
    // Only collect plain embedded text automatically. Keep ASS styling and
    // picture subtitles in the page renderer unless explicitly simplified.
    const sidecar =
      !sub &&
      known &&
      modes?.text &&
      windowed &&
      codec &&
      (selectedTrack?.captionOrdinal !== undefined ||
        /^(subrip|srt|webvtt|mov_text|text)$/.test(codec))
        ? candidate
        : undefined;
    const ordinal = text
      ? undefined
      : id === 'remux' && !copySound
        ? alternate
        : chosen;
    const needsFix = () =>
      !signal.aborted &&
      (!detected ||
        (canTry &&
          missingAudio(video.current, !!current.current.state.decodeFailure)));
    let unclaimed: string | undefined;
    try {
      const existing =
        text &&
        tracks.find(
          (track) =>
            track.captionOrdinal === subtitle && track.id.startsWith('file:')
        );
      if (existing) {
        current.current.setSubtitle(existing.id);
        return;
      }
      const name = 'sub-' + subtitle + '.vtt';
      const feed =
        text && windowed ? makeFeed(name, subtitle!, repair?.id) : undefined;
      const startMs = Math.max(0, Math.round(resume().at));
      const answer = feed
        ? await firstCaptions(feed, startMs, video.current, signal)
        : await client.request<Answer>('POST', endpoint, {
            signal,
            body: {
              MediaSourceId: source.Id,
              playKey,
              replace: repair?.id,
              mode: sub ? 'subtitle' : mode,
              audio: ordinal,
              audioCodec:
                ordinal === undefined
                  ? undefined
                  : audio[ordinal]?.Codec?.toLowerCase(),
              startMs,
              subtitle,
              subtitleCodec: sub?.Codec?.toLowerCase(),
              sidecar,
              sidecarCodec: sidecar === undefined ? undefined : codec,
              burn,
              allowToneMap: mode === 'colours' || (burn && hdr),
              stereo:
                !text &&
                id !== 'remux' &&
                (stereo || id === 'audio' || id === 'both'),
              automatic: detected,
            },
          });
      if ('id' in answer) unclaimed = answer.id;
      if (!needsFix()) return;
      if ('text' in answer) {
        const files = current.current.subtitleFiles;
        if (!text || !files) throw new Error();
        if (feed) feed.initial = answer;
        await files.add(captionFile(name, answer, feed, subtitle!));
        return;
      }
      if (
        text ||
        typeof answer.hasAudio !== 'boolean' ||
        (known && hasAudio && !answer.hasAudio)
      )
        throw new Error();
      // Keep direct playback alive while testing this exact HLS rendition at
      // the current position. Native hosts use the server's segment check.
      if (device.parallelProbe) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const position = resume().at;
          await verifyRepair(
            client.url(manifest(answer.id)),
            position,
            answer.hasAudio,
            signal,
            !!detected
          );
          if (!needsFix()) return;
          if (Math.abs(resume().at - position) <= 6000) break;
          if (attempt === 1) throw new Error();
        }
      }
      if (!needsFix()) return;
      change({
        ...resume(),
        mode,
        id: answer.id,
        audio: ordinal,
        stereo: answer.stereo,
        expectAudio: answer.hasAudio,
        automatic: !!detected,
        toneMapped: answer.toneMapped,
        captions:
          subtitleId && sidecar !== undefined && answer.sidecar === sidecar
            ? makeFeed(subtitleId, sidecar, answer.id)
            : undefined,
      });
      unclaimed = undefined;
    } catch (reason) {
      if (!signal.aborted && !detected) {
        const status = (reason as { status?: number })?.status;
        if (status === 429)
          toast.error(t`The server is busy. Try again shortly.`);
        else if (status === 408)
          toast.error(
            t`Preparing this fix took too long. Try another version.`
          );
        else if (status === 404)
          toast.error(
            t`This play has expired. Reopen this version to try again.`
          );
        else if (unclaimed || status === 422)
          toast.error(
            t`This fix couldn’t be verified. Playback was left unchanged.`
          );
        else toast.error(t`This fix is unavailable. Try another version.`);
      }
    } finally {
      if (unclaimed)
        void client
          .request('DELETE', path(unclaimed), { keepalive: true })
          .catch(() => {});
      if (pending.current?.controller === controller) {
        pending.current = null;
        if (loading !== undefined) toast.dismiss(loading);
      }
    }
  });

  // A local alternative can still fail on this file. Never undo a subsequent
  // manual track change, and do not leave a second silent track selected.
  const trial = React.useRef<{ from: string; to: string } | undefined>(
    undefined
  );
  React.useEffect(() => {
    const test = trial.current;
    if (!test) return;
    if (audioId !== test.to || !automatic) {
      trial.current = undefined;
      return;
    }
    if (!canTry) return;
    const timer = setTimeout(() => {
      if (test !== trial.current) return;
      trial.current = undefined;
      if (
        current.current.state.audio === test.to &&
        missingAudio(video.current, !!current.current.state.decodeFailure)
      )
        current.current.setAudio(test.from);
    }, 3000);
    return () => clearTimeout(timer);
  }, [audioId, automatic, canTry, current, video]);

  // One automatic action, after sustained missing audio or a decoder error.
  React.useEffect(() => {
    if ((!prediction && !localAlternate) || attempted.current || !canTry)
      return;
    const timer = setTimeout(
      () => {
        if (attempted.current || !missingAudio(video.current, !!decodeFailure))
          return;
        if (localAlternate && audioId) {
          attempted.current = true;
          trial.current = { from: audioId, to: localAlternate };
          current.current.setAudio(localAlternate);
        } else if (
          prediction &&
          typeof (
            video.current as { webkitAudioDecodedByteCount?: number } | null
          )?.webkitAudioDecodedByteCount === 'number'
        )
          void run.current('audio', prediction);
      },
      decodeFailure ? 0 : 3000
    );
    return () => clearTimeout(timer);
  }, [
    prediction,
    device.revision,
    localAlternate,
    canTry,
    decodeFailure,
    audioId,
    video,
    run,
    current,
  ]);

  const active = repair?.id;
  React.useEffect(() => {
    if (!active) return;
    if (!enabled) {
      void run.current('original');
      return;
    }
    if (error) return;
    const signal = new AbortController();
    // Bound a paused lease. Resume on the original when the replacement expires.
    const release = paused
      ? setTimeout(() => void run.current('original'), 5 * 60_000)
      : undefined;
    const timer = setInterval(() => {
      void client
        .request('POST', path(active), { signal: signal.signal })
        .catch((reason) => {
          if (!signal.signal.aborted && reason?.status === 404)
            void run.current('original');
        });
    }, 45_000);
    return () => {
      signal.abort();
      clearInterval(timer);
      clearTimeout(release);
    };
  }, [active, enabled, error, paused, client, run]);

  const options: Track[] = [];
  if (active)
    options.push({ id: 'original', label: t`Restore original playback` });
  if (enabled && modes) {
    const hls =
      !device.remote &&
      (!ambiguous || !!active) &&
      (caps?.engine !== 'browser' || caps.hls);
    const directVideo =
      !known ||
      (codecName(picture?.Codec) === 'h264' &&
        (picture?.BitDepth ?? 8) <= 8 &&
        !hdr);
    const canEncode =
      hls &&
      modes.video &&
      picture?.DvProfile !== 5 &&
      (!stereo || modes.audio) &&
      (!hdr || modes.colours);
    if (
      hls &&
      modes.audio &&
      hasAudio &&
      !repair?.stereo &&
      (directVideo || (active && canEncode))
    )
      options.push({
        id: 'audio',
        label: t`Fix audio`,
        detail: t`Play this audio track in stereo`,
      });
    if (
      hls &&
      modes.remux &&
      directVideo &&
      !active &&
      (copySound || alternate !== undefined)
    )
      options.push({
        id: 'remux',
        label: t`Try a different container`,
        detail: copySound
          ? t`Keep the original video and audio`
          : t`Use the matching AAC track without re-encoding`,
      });
    if (canEncode) {
      if ((hdr || !known) && modes.colours)
        options.push({
          id: 'colours',
          label: error ? t`Fix HDR video` : t`Fix washed-out colours`,
          detail: stereo
            ? t`Convert HDR to SDR with stereo audio at the same resolution`
            : t`Convert HDR to SDR at the same resolution`,
        });
      if (!hdr) {
        if (stereo || (error && hasAudio && modes.audio))
          options.push({
            id: 'both',
            label: t`Fix audio and video`,
            detail: t`H.264 video at the same resolution with stereo audio`,
          });
        if (!stereo)
          options.push({
            id: 'video',
            label: t`Fix video`,
            detail: t`Convert to H.264 at the same resolution`,
          });
      }
    }
    if (known)
      subtitles.forEach((s, i) => {
        const kind = subtitleKind(s.Codec);
        if (
          !kind ||
          (kind === 'text' &&
            (!modes.text ||
              !player.subtitleFiles ||
              repair?.mode.startsWith('sub:'))) ||
          (kind === 'picture' && (!modes.picture || !canEncode))
        )
          return;
        const name = trackLabel(s, i + 1);
        options.push({
          id: 'sub:' + i,
          label: t`Fix subtitles · ${name}`,
          detail:
            kind === 'text'
              ? t`Use plain text without re-encoding video`
              : hdr
                ? stereo
                  ? t`Burn into SDR video with stereo audio`
                  : t`Burn into the video in SDR`
                : stereo
                  ? t`Burn into the video with stereo audio`
                  : t`Burn into the video for this play`,
        });
      });
  }
  if (!options.length) return;
  return {
    options,
    active: active ? repair.mode : null,
    run: (id) => {
      if (options.some((o) => o.id === id)) void run.current(id);
    },
  };
}
