import { openHls } from './hls';

interface PlaybackEvidence extends HTMLVideoElement {
  webkitAudioDecodedByteCount?: number;
  mozHasAudio?: boolean;
  audioTracks?: ArrayLike<{ enabled: boolean }>;
}

/**
 * The clock and `playing` event advance even on some silent streams. Require
 * decoded audio and displayed frames to increase wherever counters exist.
 * Other browsers can only confirm an enabled or demuxed audio track, which
 * cannot establish that the speakers are actually producing sound.
 */
export function observePlayback(
  video: PlaybackEvidence,
  expectAudio: boolean,
  requireDecodedAudio = false
) {
  const started = video.currentTime;
  const bytes = video.webkitAudioDecodedByteCount ?? 0;
  const initial = video.getVideoPlaybackQuality?.();
  const shown = initial
    ? initial.totalVideoFrames - initial.droppedVideoFrames
    : 0;
  const audio = (parsedAudio: boolean) => {
    if (typeof video.webkitAudioDecodedByteCount === 'number')
      return video.webkitAudioDecodedByteCount > bytes;
    // Automatic switches require positive evidence of actual decoding.
    if (requireDecodedAudio) return false;
    if (typeof video.mozHasAudio === 'boolean') return video.mozHasAudio;
    if (video.audioTracks)
      return Array.from(video.audioTracks).some((track) => track.enabled);
    return parsedAudio;
  };
  return (parsedAudio: boolean): 'waiting' | 'ready' | 'failed' => {
    const elapsed = video.currentTime - started;
    if (video.seeking || video.readyState < 2 || elapsed < 0.25)
      return 'waiting';
    const frames = video.getVideoPlaybackQuality?.();
    if (
      video.videoWidth > 0 &&
      video.videoHeight > 0 &&
      (!frames ||
        frames.totalVideoFrames - frames.droppedVideoFrames > shown) &&
      (!expectAudio || audio(parsedAudio))
    )
      return 'ready';
    return elapsed >= 2 ? 'failed' : 'waiting';
  };
}

/**
 * Exercise the same native HLS or hls.js/light path as videoEngine at the
 * requested position. Keep the current player (including its audio) intact
 * until the replacement has shown advancing video and the expected audio.
 */
export function verifyRepair(
  url: string,
  startMs: number,
  expectAudio: boolean,
  signal: AbortSignal,
  requireDecodedAudio = false
): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.disableRemotePlayback = true;
    video.disablePictureInPicture = true;
    video.preload = 'auto';
    video.setAttribute('aria-hidden', 'true');
    video.style.cssText =
      'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
    const start = startMs / 1000;
    let hls: ReturnType<typeof openHls>;
    let parsedAudio = false;
    let observe: ReturnType<typeof observePlayback> | undefined;
    let done = false;

    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', abort);
      clearTimeout(timeout);
      clearInterval(poll);
      video.onerror =
        video.onended =
        video.onplaying =
        video.onloadedmetadata =
          null;
      video.pause();
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
      video.remove();
      if (error) reject(error);
      else resolve();
    };
    const fail = () => finish(new Error('HLS playback verification failed'));
    const abort = () =>
      finish(signal.reason || new DOMException('', 'AbortError'));
    const timeout = setTimeout(fail, 15_000);
    const poll = setInterval(() => {
      const result = observe?.(parsedAudio);
      if (result === 'failed') fail();
      if (result === 'ready') finish();
    }, 100);

    signal.addEventListener('abort', abort);
    video.onerror = video.onended = fail;
    video.onplaying = () => {
      if (Math.abs(video.currentTime - start) > 1) return fail();
      observe ??= observePlayback(video, expectAudio, requireDecodedAudio);
    };
    video.onloadedmetadata = () => {
      if (start) video.currentTime = start;
      void video.play().catch(fail);
    };

    document.body.append(video);
    hls = openHls(video, url, start, fail, () => {
      parsedAudio = true;
    });
  });
}
