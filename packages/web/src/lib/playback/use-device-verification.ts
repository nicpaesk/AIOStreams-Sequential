import React from 'react';
import { t } from '@lingui/core/macro';
import { toast } from '@/lib/toast';
import { useLatest } from '@/hooks/use-latest';
import { currentHost } from '@/lib/hosts';
import type { SourceInfo } from '@/lib/jellyfin/types';
import type { PlayerController } from './controller';
import type { Repair } from './use-repair';
import {
  type PlaybackSignals,
  htmlSignals,
  listenForOutputChanges,
  observeNative,
  playingRemotely,
} from './device-verification';
import { hlsStreams } from './hls';
import { observePlayback } from './verify-repair';

type Outcome = 'ready' | 'failed' | 'inconclusive';
type Observation = {
  route: object;
  host: string;
  outcome: Outcome;
  signals: PlaybackSignals;
};

/**
 * Observe the selected player at startup and once per output/track change.
 * Keep only this play's latest snapshot. Never test a speaker, open another
 * player on a TV, persist a profile or treat an SDR screen as a decode failure.
 */
export function useDeviceVerification(
  enabled: boolean,
  source: SourceInfo,
  player: PlayerController,
  video: React.RefObject<HTMLVideoElement | null>,
  repair: Repair | undefined,
  change: (next: Repair) => void
) {
  const host = currentHost();
  const { htmlVideo, playbackSignals, onOutputChange } = player;
  const { error, started, loaded, paused, passthrough, stream, audio } =
    player.state;
  const latest = useLatest(player);
  const [revision, rescan] = React.useReducer((n: number) => n + 1, 0);
  const [last, record] = React.useState<Observation>();
  const resolved = React.useRef(false);
  const remote = !!htmlVideo && playingRemotely(video.current);
  const suspended = typeof document !== 'undefined' && document.hidden;
  const parallelProbe = !host.player && !host.tv && !remote;
  const probed = source.aiostreams?.mediaInfoQuality === 'probe';
  const expectAudio =
    repair?.expectAudio ??
    (probed &&
      !!source.MediaStreams?.some((t) => t.Type === 'Audio' && !t.IsExternal));
  const route = React.useMemo(
    () => ({}),
    [
      revision,
      host.name,
      htmlVideo,
      source.Id,
      repair?.id,
      playbackSignals,
      audio,
      passthrough,
      expectAudio,
      enabled,
    ]
  );
  const observed = last?.route === route ? last : undefined;
  const awaitingPlay = loaded && paused;

  React.useEffect(() => {
    if (!enabled) return;
    const stop = listenForOutputChanges(
      htmlVideo ? video.current : null,
      rescan
    );
    const off = onOutputChange?.(rescan);
    return () => {
      stop();
      off?.();
    };
  }, [enabled, video, htmlVideo, onOutputChange]);

  React.useEffect(() => {
    if (!enabled || observed || remote || suspended) return;
    const starting = !!repair?.id && !resolved.current;
    const rollback = () => {
      if (!starting || resolved.current || !repair) return;
      resolved.current = true;
      const { state, playhead } = latest.current;
      change({
        mode: 'original',
        at: state.loaded ? playhead.positionMs : repair.at,
        paused: state.loaded ? state.paused : repair.paused,
        rate: state.loaded ? state.rate : repair.rate,
        audioId: repair.audioId,
        subtitleId: repair.subtitleId,
      });
      toast.error(t`The fix couldn’t play. Returning to the original stream.`);
    };
    if (error) return rollback();
    if (awaitingPlay || (!starting && !started)) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    let observe: ReturnType<typeof observePlayback> | undefined;
    // A seek resets the clock and may reset decoder counters too.
    const element = htmlVideo ? video.current : null;
    const reset = () => {
      observe = undefined;
    };
    element?.addEventListener?.('seeking', reset);
    const native = observeNative(expectAudio);
    const finish = (outcome: Outcome, signals: PlaybackSignals) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearTimeout(timeout);
      record({
        host: host.name,
        route,
        outcome,
        signals: { ...signals, passthrough },
      });
      if (!starting || !repair) return;
      if (outcome === 'failed') return rollback();
      resolved.current = true;
      if (repair.automatic && outcome === 'ready')
        toast.info(t`Playing with stereo audio.`);
      else if (repair.toneMapped)
        toast.info(t`Playing in SDR at the original resolution.`);
    };
    const timeout = setTimeout(
      () => finish('failed', { engine: htmlVideo ? 'html' : 'native' }),
      20_000
    );
    const poll = async () => {
      if (closed) return;
      const { state, playhead } = latest.current;
      if (state.started && !state.waiting && !state.paused) {
        if (htmlVideo) {
          const el = video.current;
          if (el && !el.seeking && el.readyState >= 2) {
            observe ??= observePlayback(el, expectAudio, !!repair?.automatic);
            const parsed = hlsStreams(el);
            const verdict = observe(parsed?.hasAudio ?? true);
            if (verdict !== 'waiting') {
              const signals = htmlSignals(el, parsed);
              const limited = expectAudio && signals.hasAudio === undefined;
              return finish(
                verdict === 'ready' && limited ? 'inconclusive' : verdict,
                signals
              );
            }
          }
        } else {
          let sample: PlaybackSignals = { engine: 'native' };
          try {
            sample = (await playbackSignals?.()) ?? sample;
          } catch {
            /* Older hosts expose only the clock. */
          }
          if (closed) return;
          const verdict = native(playhead.positionMs, sample);
          if (verdict !== 'waiting') return finish(verdict, sample);
        }
      }
      timer = setTimeout(() => void poll(), htmlVideo ? 100 : 500);
    };
    void poll();
    return () => {
      element?.removeEventListener?.('seeking', reset);
      closed = true;
      clearTimeout(timer);
      clearTimeout(timeout);
    };
  }, [
    enabled,
    observed,
    remote,
    suspended,
    route,
    repair,
    change,
    error,
    awaitingPlay,
    started,
    host.name,
    htmlVideo,
    latest,
    video,
    expectAudio,
    passthrough,
    playbackSignals,
  ]);

  return {
    revision,
    remote,
    parallelProbe,
    allowAutomatic:
      parallelProbe &&
      !suspended &&
      !passthrough &&
      !stream &&
      !player.external &&
      observed?.outcome !== 'ready',
    observation: observed,
  };
}
