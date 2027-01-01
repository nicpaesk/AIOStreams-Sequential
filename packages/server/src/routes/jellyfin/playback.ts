import { Router, type Request, type Response } from 'express';
import { sequentialEnabled } from './groups.js';
import {
  allSourcesOf,
  chooseReleaseFile,
  config as appConfig,
  createLogger,
  encodeItemId,
  lookupFor,
  couldHaveSegments,
  programmeTarget,
  isMemoFresh,
  offeredSources,
  playableSources,
  resolveByItem,
  segmentsFor,
  StaleGroupError,
  resolveByMediaSource,
  resolveByPlaySession,
  resolveByClient,
  writeClientSession,
  type ContentDescriptor,
  type DeviceProfile,
  type MediaSourceRecord,
  type MemoPointer,
  type PlaybackMemo,
  type PlaySupport,
} from '@aiostreams/core';
import {
  bodyField,
  bodyOf,
  contextFromCredentials,
  jfOptional,
  param,
  qs,
  type JellyfinRequestContext,
} from './context.js';
import {
  decodeForRequest,
  mediaSourcesFrom,
  trackPreferences,
  nothingToPlayPath,
  placeholderSources,
} from './items.js';
import {
  applyProbedMediaInfo,
  enrichSourceSubtitles,
  maxVersionsFor,
  resolvePlayback,
  savePlaybackUpdate,
  type VideoFile,
} from './resolve.js';

const logger = createLogger('jellyfin');
const router: Router = Router({ mergeParams: true });

interface Located {
  ctx: JellyfinRequestContext;
  descriptor: ContentDescriptor;
  itemId: string;
  memo: PlaybackMemo | null;
  /** The source id the client named, when it is not the item id. */
  requestedMsid?: string;
}

/**
 * Finds the config and item behind a request that may carry no credential:
 * the token or path if present, else the play session or media source id
 * recorded by PlaybackInfo.
 */
async function locate(
  req: Request,
  rawItemId: string,
  opts: {
    /* Routes that carry the source id in the path rather than the query. */
    hintMsid?: string;
    /* The session's list, which the request itself may no longer select. */
    bySession?: boolean;
  } = {}
): Promise<Located | null> {
  const psid = qs(req, 'PlaySessionId');
  const bodyMsid = bodyField(req, 'MediaSourceId');
  const rawMsid =
    qs(req, 'MediaSourceId') ??
    (typeof bodyMsid === 'string' && bodyMsid ? bodyMsid : undefined) ??
    opts.hintMsid;
  const itemId = rawItemId.replace(/-/g, '').toLowerCase();
  let ctx = req.jf;
  let session: MemoPointer | undefined;
  if (psid && (!ctx || opts.bySession))
    session = await resolveByPlaySession(psid);
  else if (ctx && opts.bySession)
    session = await resolveByClient(ctx.token, itemId);

  if (!ctx) {
    const pointer =
      session ??
      (rawMsid && rawMsid.replace(/-/g, '').toLowerCase() !== itemId
        ? await resolveByMediaSource(rawMsid.replace(/-/g, '').toLowerCase())
        : undefined) ??
      (await resolveByMediaSource(itemId));
    if (!pointer) return null;
    ctx =
      (await contextFromCredentials(
        req,
        pointer.uuid,
        pointer.encryptedPassword,
        pointer.profile
      )) ?? undefined;
    if (!ctx) return null;
  }

  let decoded = await decodeForRequest(ctx, rawItemId);
  let requestedMsid: string | undefined;
  if (decoded?.kind === 'source') {
    const pointer = await resolveByMediaSource(decoded.msid);
    if (!pointer || pointer.uuid !== ctx.uuid) return null;
    requestedMsid = decoded.msid;
    decoded = await decodeForRequest(ctx, pointer.itemId);
  }
  if (!decoded || decoded.kind !== 'descriptor') return null;
  let d = decoded.descriptor;
  let playedId = itemId;
  if (d.k === 'program') {
    d = await programmeTarget(await ctx.engine(), ctx.scope(), d);
    // Live, it shares the channel's memo, so either id finds the same session.
    if (d.k !== 'episode') playedId = encodeItemId(d);
  }
  if (
    d.k !== 'movie' &&
    d.k !== 'episode' &&
    d.k !== 'series' &&
    d.k !== 'boxset' &&
    d.k !== 'season'
  )
    return null;
  if (rawMsid) {
    const norm = rawMsid.replace(/-/g, '').toLowerCase();
    if (norm !== itemId && norm !== playedId) requestedMsid = norm;
  }
  // Sequential search scopes also include the active profile.
  const scope =
    opts.bySession &&
    session?.scope &&
    session.uuid === ctx.uuid &&
    (session.profile ?? '') === (ctx.profile.id ?? '') &&
    session.itemId === playedId
      ? session.scope
      : ctx.scope();
  const memo = await resolveByItem(ctx.uuid, scope, playedId).then(
    (m) => m ?? null
  );
  return {
    ctx,
    descriptor: d as ContentDescriptor,
    itemId: playedId,
    memo,
    requestedMsid,
  };
}

/* A client retrying a failed play must not rerun the pipeline against an addon that is failing. */
const EMPTY_MEMO_REUSE_MS = 30_000;

async function ensureMemo(
  loc: Located,
  /* `current` reruns a memo past its reuse window, `force` any memo. */
  opts: {
    current?: boolean;
    force?: boolean;
    all?: boolean;
    prefetch?: boolean;
  } = {}
): Promise<PlaybackMemo | null> {
  const { memo, descriptor } = loc;
  const resolvable = descriptor.k === 'movie' || descriptor.k === 'episode';
  const rerun =
    resolvable &&
    (opts.force ||
      (opts.current && memo && !isMemoFresh(memo)) ||
      (opts.prefetch && memo?.groups && !memo.groups.prefetch));
  if (!rerun) {
    if (memo && playableSources(memo.sources).length) return memo;
    if (!resolvable) return null;
    if (memo && Date.now() - memo.createdAt < EMPTY_MEMO_REUSE_MS) return memo;
  }
  return resolvePlayback(loc.ctx, descriptor, {
    force: true,
    all: opts.all,
    refresh: opts.force,
    prefetch: opts.prefetch,
  });
}

/**
 * With `AllVersions`, the versions past the version limit too, running the
 * pipeline again when they are no longer kept.
 */
async function versionsFor(
  req: Request,
  loc: Located,
  listing: boolean
): Promise<{
  memo: PlaybackMemo | null;
  sources: MediaSourceRecord[];
  all: boolean;
}> {
  const all = bodyOf(req).AllVersions === true;
  const prefetch =
    listing &&
    all &&
    loc.ctx.userData.groups?.prefetch === true &&
    sequentialEnabled(loc.ctx.userData);
  const step = bodyOf(req).NextGroup;
  let memo =
    typeof step === 'string'
      ? await resolvePlayback(loc.ctx, loc.descriptor, {
          nextGroup: step,
          all,
          prefetch,
        })
      : await ensureMemo(loc, { ...listingOptions(req, loc), all, prefetch });
  if (!memo || !all) return { memo, sources: memo?.sources ?? [], all };
  // A version the memo has plays without a new search.
  const named = loc.requestedMsid;
  if (named && memo.sources.some((s) => s.msid === named))
    return { memo, sources: memo.sources, all };
  let every = await allSourcesOf(memo);
  if (!every) {
    if (step) throw new StaleGroupError();
    memo =
      (await resolvePlayback(loc.ctx, loc.descriptor, {
        force: true,
        all,
        prefetch,
      })) ?? memo;
    every = await allSourcesOf(memo);
  }
  return { memo, sources: every ?? memo.sources, all };
}

/**
 * A client that lists versions here rather than from the item page can ask
 * for a list no older than the reuse window (`Fresh`) or a new run that
 * retries failed addons (`Refresh`). A named version keeps its list.
 */
function listingOptions(req: Request, loc: Located) {
  if (!req.jf || loc.requestedMsid) return {};
  const body = bodyOf(req);
  return { current: body.Fresh === true, force: body.Refresh === true };
}

// These clients ask for PlaybackInfo only from their player, without IsPlayback.
const PLAY_ONLY_CLIENTS =
  /^(jellyfin for android|swiftfin|wholphin|fladder|pelagica|blink)\b/i;
// ARVIO's Android app sends IsPlayback while listing versions, then plays the
// listed URL without asking again.
const LISTING_CLIENTS = /^arvio$/i;

function isPlaying(req: Request, loc: Located): boolean {
  if (loc.requestedMsid) return true;
  if (LISTING_CLIENTS.test(loc.ctx.client.name)) return false;
  const flag = qs(req, 'IsPlayback') ?? bodyField(req, 'IsPlayback');
  if (flag !== undefined) return flag === 'true' || flag === true;
  return PLAY_ONLY_CLIENTS.test(loc.ctx.client.name);
}

/** Without an id, the first version every client is offered. */
function pickSource(
  memo: PlaybackMemo,
  requestedMsid?: string
): MediaSourceRecord | undefined {
  return requestedMsid
    ? memo.sources.find((s) => s.msid === requestedMsid)
    : memo.sources.find((s) => !s.needs);
}

function fieldsOf(req: Request): ReadonlySet<string> | undefined {
  const asked = qs(req, 'MediaSourceFields');
  return asked
    ? new Set(asked.split(',').map((f) => f.trim().toLowerCase()))
    : undefined;
}

function playSupportOf(req: Request): PlaySupport {
  const body = bodyOf(req);
  return {
    headers: body.EnableRequiredHttpHeaders === true,
    youtube: body.EnableYouTube === true,
    torrent: body.EnableTorrents === true,
    usenet: body.EnableUsenet === true,
  };
}

function videoFileOf(req: Request): VideoFile | undefined {
  const { VideoHash: hash, VideoSize: size } = bodyOf(req);
  if (typeof hash !== 'string' || !/^[0-9a-f]{16}$/i.test(hash)) return;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0)
    return;
  return { hash: hash.toLowerCase(), size };
}

/**
 * Answers "a provider covers this kind of item", not "we have some": a client
 * that gates its segments request on the flag needs it before anything has been
 * looked up. The lookup is warmed instead, and this runs on item open as well as
 * on play, so it has usually landed by the time the player asks.
 */
function hasSegments(ctx: JellyfinRequestContext, memo: PlaybackMemo): boolean {
  if (!appConfig.jellyfin.segments.enabled) return false;
  if (ctx.userData.jellyfin?.segments === false) return false;
  const lookup = lookupFor(memo.descriptor, memo.runtimeMs);
  const credentials = { pmdbApiKey: ctx.userData.pmdbApiKey };
  if (!lookup || !couldHaveSegments(lookup, credentials)) return false;
  void segmentsFor(lookup, credentials).catch(() => undefined);
  return true;
}

async function playbackInfo(req: Request, res: Response) {
  const body = bodyOf(req);
  const step = body.NextGroup;
  if (
    step !== undefined &&
    (!req.jf ||
      req.method !== 'POST' ||
      typeof step !== 'string' ||
      !/^[a-f0-9]{32}$/.test(step) ||
      body.AllVersions !== true ||
      body.Refresh === true ||
      body.MediaSourceId ||
      qs(req, 'MediaSourceId'))
  ) {
    res
      .status(req.jf ? 400 : 401)
      .json({ Message: 'Invalid group search request' });
    return;
  }
  const loc = await locate(req, param(req, 'itemId'));
  if (!loc) {
    res
      .status(404)
      .json({ MediaSources: [], PlaySessionId: '', ErrorCode: 'NotAllowed' });
    return;
  }
  const profile = bodyOf(req).DeviceProfile as DeviceProfile | undefined;
  const support = playSupportOf(req);
  const listing =
    !!req.jf &&
    !loc.requestedMsid &&
    !isPlaying(req, loc) &&
    (loc.descriptor.k === 'movie' || loc.descriptor.k === 'episode');
  if (step && !listing) {
    res.status(400).json({ Message: 'A version listing is required' });
    return;
  }
  let result: Awaited<ReturnType<typeof versionsFor>>;
  try {
    result = await versionsFor(req, loc, listing);
  } catch (error) {
    if (!(error instanceof StaleGroupError)) throw error;
    res.status(409).json({
      Message:
        'This search has changed or expired. Search again to start over.',
    });
    return;
  }
  const { memo, sources: versions, all } = result;
  const groups = listing && all ? memo?.groups : undefined;
  const extension = groups
    ? {
        AIOStreamsGroups:
          groups.expiresAt && groups.expiresAt <= Date.now()
            ? { ...groups, token: undefined }
            : groups,
      }
    : {};
  if (groups) res.setHeader('Cache-Control', 'no-store');
  const offered = memo
    ? offeredSources(
        versions,
        support,
        all ? Infinity : maxVersionsFor(loc.ctx)
      )
    : [];
  if (!memo || !offered.length) {
    res.json({
      ...extension,
      MediaSources: placeholderSources(req, loc.ctx, loc.itemId, true),
      PlaySessionId: memo?.psid ?? '',
      ErrorCode: 'NoCompatibleStream',
    });
    return;
  }
  // A named version past the limit joins the memo, which later routes read.
  // One no longer listed lends its id to none.
  const named = loc.requestedMsid
    ? offeredSources(versions, support, Infinity).find(
        (s) => s.msid === loc.requestedMsid
      )
    : undefined;
  if (named && !memo.sources.includes(named)) {
    memo.sources.push(named);
    await savePlaybackUpdate(loc.ctx, memo);
  }
  if (req.jf)
    await writeClientSession(
      req.jf.token,
      memo,
      loc.ctx.scope(),
      loc.ctx.profile.id || undefined
    );
  const target = loc.requestedMsid ?? offered[0].msid;
  if (bodyOf(req).SkipSubtitles !== true)
    await enrichSourceSubtitles(loc.ctx, memo, target, videoFileOf(req));
  await applyProbedMediaInfo(loc.ctx, memo, target, {
    playing: isPlaying(req, loc),
  });
  const sources = mediaSourcesFrom(req, loc.ctx, memo, {
    firstId: named?.msid ?? loc.itemId,
    tracks: await trackPreferences(loc.ctx),
    offered: named ? [named] : offered,
    support,
    profile,
    hasSegments: hasSegments(loc.ctx, memo),
    fields: fieldsOf(req),
  });
  res.json({ MediaSources: sources, PlaySessionId: memo.psid, ...extension });
}

router.get('/Items/:itemId/PlaybackInfo', jfOptional(playbackInfo));
router.post('/Items/:itemId/PlaybackInfo', jfOptional(playbackInfo));
router.get('/Items/:itemId/MediaSources', jfOptional(playbackInfo));

async function chooseFile(req: Request, res: Response) {
  const loc = await locate(req, param(req, 'itemId'));
  const files = bodyOf(req).Files;
  const memo = loc && Array.isArray(files) ? await ensureMemo(loc) : null;
  if (!loc || !memo || !Array.isArray(files)) {
    res.status(404).json({ Message: 'Item not found' });
    return;
  }
  const source = pickSource(memo, loc.requestedMsid);
  const index = await chooseReleaseFile(
    source?.filename ?? source?.extension.folderName ?? '',
    files.map((f: { Name?: unknown; Size?: unknown }) => ({
      name: String(f.Name ?? ''),
      size: Number(f.Size) || 0,
    })),
    memo.titleMetadata
  );
  res.json({ Index: index ?? null });
}

router.post('/Items/:itemId/ChooseFile', jfOptional(chooseFile));

async function streamHandler(req: Request, res: Response) {
  const loc = await locate(req, param(req, 'itemId'), { bySession: true });
  if (!loc) {
    res.status(404).json({ Message: 'Item not found' });
    return;
  }
  const memo = await ensureMemo(loc);
  const source = memo ? pickSource(memo, loc.requestedMsid) : undefined;
  if (!source) {
    res.status(404).json({ Message: 'No playable stream' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(
    302,
    source.notice ? nothingToPlayPath(req, loc.ctx) : source.url
  );
}

const STREAM_PATHS = [
  '/Videos/:itemId/stream',
  '/Videos/:itemId/stream.:ext',
  '/Videos/:itemId/stream/:filename',
  '/Videos/:itemId/original',
  '/Videos/:itemId/original.:ext',
  '/Items/:itemId/Download',
  '/Items/:itemId/File',
];
router.get(STREAM_PATHS, jfOptional(streamHandler));
router.head(STREAM_PATHS, jfOptional(streamHandler));

router.get(
  [
    '/Videos/:itemId/master.m3u8',
    '/Videos/:itemId/main.m3u8',
    '/Videos/:itemId/live.m3u8',
    '/Videos/:itemId/hls1/{*rest}',
    '/Videos/:itemId/hls/{*rest}',
  ],
  (_req, res) => {
    res.status(501).json({
      Message: 'Transcoding is not available; this server only direct plays.',
    });
  }
);

export { locate, ensureMemo, pickSource };
export default router;
