import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import {
  SettingsRepository,
  settingsStore,
  type StreamLookupOptions,
  type SequentialSnapshot,
  type UserData,
} from '@aiostreams/core';
import type { JellyfinRequestContext } from '../src/routes/jellyfin/context.js';
import {
  resolvePlayback,
  savePlaybackUpdate,
} from '../src/routes/jellyfin/resolve.js';

beforeAll(async () => {
  vi.spyOn(SettingsRepository, 'getAll').mockResolvedValue([]);
  vi.spyOn(SettingsRepository, 'getVersion').mockResolvedValue(0);
  await settingsStore.initialise();
  vi.restoreAllMocks();
});

afterEach(() => vi.useRealTimers());

function fixture(item: string, delay = 0) {
  const calls: StreamLookupOptions[] = [];
  const userData = {
    groups: {
      enabled: true,
      behaviour: 'sequential',
      groupings: [
        { addons: ['a'], condition: 'true' },
        { addons: ['b'], condition: 'false' },
      ],
    },
  } as UserData;
  const engine = {
    getMeta: async () => ({}),
    getStreamContext: () => null,
    getStreams: async (
      _id: string,
      _type: string,
      _precache: boolean,
      opts: StreamLookupOptions
    ) => {
      calls.push(opts);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const snapshot = {
        trace: [],
        scope: 'fixture',
        remaining: opts.previous ? 0 : 1,
        nextGroup: opts.previous ? undefined : 2,
      } as SequentialSnapshot;
      opts.capture?.(snapshot);
      return { data: { streams: [] }, errors: [] };
    },
  };
  const ctx = {
    uuid: 'group-test',
    userData,
    profile: { id: 'test' },
    scope: () => 'profile-v1',
    metas: new Map(),
    engine: async () => engine,
  } as unknown as JellyfinRequestContext;
  const query = (step?: string, scope = 'profile-v1') =>
    resolvePlayback(
      { ...ctx, scope: () => scope },
      { k: 'movie', t: 'movie', i: item },
      { all: true, force: true, nextGroup: step, refresh: !step }
    );
  return { calls, query, ctx };
}

test('two long sequential lookups share a single run beyond the original 60 s lease', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { query, calls } = fixture('tt0000011', 70_000);
  const a = query(),
    b = query();
  await vi.advanceTimersByTimeAsync(61_000);
  const c = query();
  await vi.advanceTimersByTimeAsync(10_000);
  const results = await Promise.all([a, b, c]);
  expect(calls).toHaveLength(1);
  expect(new Set(results.map((r) => r?.psid)).size).toBe(1);
});

test('one continuation is idempotent and expires when the search is refreshed', async () => {
  const { query, calls, ctx } = fixture('tt0000012');
  const first = await query();
  const token = first!.groups!.token!;
  expect(token).toMatch(/^[a-f0-9]{32}$/);
  await expect(query(token, 'other-profile')).rejects.toMatchObject({
    name: 'StaleGroupError',
  });
  const [a, b] = await Promise.all([query(token), query(token)]);
  await savePlaybackUpdate(ctx, first!);
  const retry = await query(token);
  expect(a?.groups?.remaining).toBe(0);
  expect(a?.psid).toBe(b?.psid);
  expect(a?.psid).toBe(retry?.psid);
  expect(calls).toHaveLength(2);
  expect(calls[1].previous?.nextGroup).toBe(2);
  const again = await query();
  expect(again?.groups?.token).not.toBe(token);
  await expect(query(token)).rejects.toMatchObject({ name: 'StaleGroupError' });
  expect(calls).toHaveLength(3);
  expect(calls[2].refresh).toBe(true);
});

test('an expired continuation never starts an automatic search', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { query, calls } = fixture('tt0000013');
  const first = await query();
  vi.setSystemTime(Date.now() + 601_000);
  await expect(query(first?.groups?.token)).rejects.toMatchObject({
    name: 'StaleGroupError',
  });
  expect(calls).toHaveLength(1);
});
