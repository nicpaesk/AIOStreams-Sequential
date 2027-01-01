import { setTimeout as sleep } from 'node:timers/promises';
import {
  Cache,
  config as appConfig,
  createLogger,
  decryptString,
  encryptString,
  getSimpleTextHash,
  newPlaySessionId,
  registerLockErrorClass,
  StaleGroupError,
  type GroupPrefetch,
  type PlaybackMemo,
  type SequentialSnapshot,
  type UserData,
} from '@aiostreams/core';

registerLockErrorClass(StaleGroupError);
const logger = createLogger('jellyfin');
const LIFETIME = 600;
const MiB = 1024 * 1024;
// This state can contain URLs and addon options. Keep it separate from
// long-lived playback records and encrypt it on the shared store.
const searches = Cache.getInstance<string, string>(
  'jellyfin-sequential',
  64 * MiB,
  undefined,
  { clone: false, sizeOf: (text: string) => 2 * text.length }
);

function seal(value: unknown) {
  const data = JSON.stringify(value);
  if (data.length > 16 * MiB) throw new Error('Search too large');
  if (searches.getType() !== 'redis') return data;
  const sealed = encryptString(data);
  if (!sealed.success) throw new Error('Cannot store search');
  return sealed.data;
}

function open(value: string) {
  const data =
    searches.getType() === 'redis' ? decryptString(value).data : value;
  if (!data) throw new StaleGroupError();
  return JSON.parse(data);
}

async function save(id: string, value: unknown, ttl: number) {
  const data = seal(value);
  await searches.set(id, data, ttl, true);
  // Redis can silently skip a value above the configured size limit.
  // Verify a potentially oversized write before advertising a continuation
  // or leaving a waiter stuck on a marker that won't be replaced.
  const limit = appConfig.resources.cache.maxValueBytes;
  if (
    searches.getType() === 'redis' &&
    limit &&
    data.length + 2 >= limit &&
    (await searches.get(id)) !== data
  ) {
    throw new StaleGroupError();
  }
}

// Tickets live only inside the private, scoped snapshot. A shared pending
// marker lets another worker wait for a slow group without reissuing it.
const PENDING = 'pending';
export function prefetchGroups(): GroupPrefetch {
  const wait = appConfig.userLimits.timeouts.maxTimeout + 10_000;
  const expiresAt = Date.now() + LIFETIME * 1000;
  return {
    expiresAt,
    async start(work) {
      const id = 'hidden:' + newPlaySessionId();
      const ready = searches.set(id, PENDING, Math.ceil(wait / 1000), true);
      void Promise.all([ready, work])
        .then(async ([, batch]) => {
          const ttl = Math.ceil((expiresAt - Date.now()) / 1000);
          if (ttl <= 0 || (await searches.get(id)) !== PENDING) return;
          await save(id, batch, ttl);
        })
        .catch(() => {
          logger.warn('could not keep prefetched group');
          void searches.delete(id).catch(() => undefined);
        });
      // Storage failure must not discard the primary result.
      await ready.catch(() => undefined);
      return id;
    },
    async read(id) {
      const stop = Date.now() + wait;
      let delay = 25;
      while (Date.now() < stop) {
        const value = await searches.get(id);
        if (!value) break;
        if (value !== PENDING) return open(value);
        await sleep(delay);
        delay = Math.min(delay * 2, 250);
      }
      throw new StaleGroupError();
    },
  };
}

export function sequentialEnabled(user: UserData) {
  return (
    !user.dynamicAddonFetching?.enabled &&
    user.groups?.enabled !== false &&
    user.groups?.behaviour === 'sequential' &&
    !!user.groups.groupings?.length
  );
}

function key(memo: PlaybackMemo, scope: string) {
  return getSimpleTextHash(
    JSON.stringify([memo.uuid, scope, memo.itemId, memo.psid])
  );
}

export async function keepGroupSearch(
  memo: PlaybackMemo,
  scope: string,
  snapshot: SequentialSnapshot,
  consumed?: string
) {
  const { trace, remaining, nextGroup } = snapshot;
  memo.groups = {
    trace,
    remaining,
    nextGroup,
    prefetch: snapshot.prefetch ? true : undefined,
  };
  const expiresAt =
    snapshot.prefetch?.expiresAt ?? Date.now() + LIFETIME * 1000;
  if (consumed) {
    memo.lastGroupStep = getSimpleTextHash(consumed);
    // The last step remains retryable only within the search lifetime.
    memo.groups.expiresAt = expiresAt;
  }
  if (!remaining) return;
  try {
    // Hidden replies expire together. Advancing cannot extend their lifetime.
    const ttl = Math.ceil((expiresAt - Date.now()) / 1000);
    if (ttl <= 0) return;
    await save(key(memo, scope), snapshot, ttl);
    memo.groups.token = newPlaySessionId();
    memo.groups.expiresAt = expiresAt;
  } catch {
    // A storage failure should never cost the viewer the streams already found.
    logger.warn('could not keep sequential search candidates');
  }
}

export async function resumeGroupSearch(
  memo: PlaybackMemo | undefined,
  scope: string,
  token: string
): Promise<SequentialSnapshot> {
  if (
    !memo ||
    memo.groups?.token !== token ||
    (memo.groups.expiresAt ?? 0) <= Date.now()
  )
    throw new StaleGroupError();
  const value = await searches.get(key(memo, scope));
  if (!value) throw new StaleGroupError();
  return open(value);
}

export async function discardGroupSearch(
  memo: PlaybackMemo,
  scope: string,
  previous?: SequentialSnapshot
) {
  const token = memo.groups?.token;
  if (!token) return;
  const expired = [key(memo, scope)];
  if (memo.groups?.prefetch) {
    // On advance, keep later batches accessible to the replacement memo.
    // A refresh abandons the entire previous search.
    const prior =
      previous ??
      (await resumeGroupSearch(memo, scope, token).catch(() => undefined));
    if (prior?.prefetch) {
      for (const [group, id] of Object.entries(prior.prefetch.tickets)) {
        if (!previous || Number(group) === previous.nextGroup) expired.push(id);
      }
    }
  }
  await Promise.all(
    expired.map((id) => searches.delete(id).catch(() => undefined))
  );
}
