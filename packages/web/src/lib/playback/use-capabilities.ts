import React from 'react';
import { currentHost } from '@/lib/hosts';
import { chosenPlayer, playsWithWebGpu } from './player-choice';
import { inspectPlayer, type Capabilities } from './compatibility-policy';

/** A short-lived snapshot local to this window. No account sync, device
 * fingerprint, test files, permission prompt, or blocking startup step. */
export function useCapabilities(enabled: boolean, browserFallback = false) {
  const host = currentHost();
  const other =
    !enabled ||
    typeof window === 'undefined' ||
    chosenPlayer().kind !== 'app' ||
    host.name !== 'browser' ||
    !!host.player ||
    !!host.play ||
    (!browserFallback && playsWithWebGpu());
  const [caps, setCaps] = React.useState<Capabilities>();
  React.useEffect(() => {
    if (!enabled) return;
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void inspectPlayer(other).then(
        (result) => {
          if (current === generation) setCaps(result);
        },
        () => {
          if (current === generation) setCaps(undefined);
        }
      );
    };
    const screen = window.matchMedia?.('(dynamic-range: high)');
    const devices = navigator.mediaDevices;
    const visible = () => {
      if (!document.hidden) refresh();
    };
    screen?.addEventListener?.('change', refresh);
    devices?.addEventListener?.('devicechange', refresh);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pageshow', refresh);
    refresh();
    return () => {
      generation++;
      screen?.removeEventListener?.('change', refresh);
      devices?.removeEventListener?.('devicechange', refresh);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('pageshow', refresh);
    };
  }, [enabled, other]);
  return enabled && caps?.engine === (other ? 'other' : 'browser')
    ? caps
    : undefined;
}
