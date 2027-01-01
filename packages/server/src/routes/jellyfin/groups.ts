import {
  Cache,
  createLogger,
  decryptString,
  encryptString,
  getSimpleTextHash,
  newPlaySessionId,
  registerLockErrorClass,
  StaleGroupError,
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
  memo.groups = { trace, remaining, nextGroup };
  if (consumed) memo.lastGroupStep = getSimpleTextHash(consumed);
  if (!remaining) return;
  try {
    let data = JSON.stringify(snapshot);
    if (data.length > 16 * MiB) throw new Error('Search too large');
    if (searches.getType() === 'redis') {
      const sealed = encryptString(data);
      if (!sealed.success) throw new Error('Cannot store search');
      data = sealed.data;
    }
    await searches.set(key(memo, scope), data, LIFETIME, true);
    memo.groups.token = newPlaySessionId();
    memo.groups.expiresAt = Date.now() + LIFETIME * 1000;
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
  const data =
    searches.getType() === 'redis' ? decryptString(value).data : value;
  if (!data) throw new StaleGroupError();
  return JSON.parse(data);
}

export async function discardGroupSearch(memo: PlaybackMemo, scope: string) {
  if (memo.groups?.token)
    await searches.delete(key(memo, scope)).catch(() => undefined);
}
