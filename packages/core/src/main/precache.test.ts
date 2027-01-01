import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AIOStreams } from './index.js';
import { AnimeDatabase } from '../anime-database/index.js';
import { Wrapper } from './wrapper.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { StreamContext } from '../streams/context.js';
import type { Addon, UserData } from '../db/schemas.js';
import type { AIOStreamsContext } from './types.js';

test(
  'next-episode precache uses fresh processors and leaves the playing episode untouched',
  { timeout: 10000 },
  async (t) => {
    t.mock.method(SettingsRepository, 'getVersion', async () => 0);
    t.mock.method(SettingsRepository, 'getAll', async () => []);
    await settingsStore.initialise();
    t.mock.method(
      AnimeDatabase.getInstance(),
      'getEntryById',
      async () => null
    );
    const user = {
      groups: {
        enabled: true,
        behaviour: 'sequential',
        groupings: [
          { addons: ['primary'], condition: 'true' },
          { addons: ['backup'], condition: 'false' },
        ],
      },
      services: [],
      presets: [],
      sortCriteria: { global: [] },
      precacheNextEpisode: true,
    } as UserData;
    const engine = new AIOStreams(user);
    const { ctx } = engine as unknown as { ctx: AIOStreamsContext };
    const providers = ['primary', 'backup'];
    ctx.addons = providers.map((name) => ({
      name,
      instanceId: name,
      enabled: true,
      timeout: 1000,
      preset: { type: 'custom', id: name, options: {} },
      manifestUrl: 'https://example.invalid/' + name + '/manifest.json',
    })) as Addon[];
    ctx.supportedResources = Object.fromEntries(
      providers.map((id) => [id, [{ name: 'stream', types: ['series'] }]])
    );
    ctx.isInitialised = true;
    t.mock.method(StreamContext.prototype, 'startAllFetches', () => {});
    t.mock.method(
      StreamContext.prototype,
      'getMetadata',
      async () => undefined
    );
    t.mock.method(
      StreamContext.prototype,
      'getEpisodeRuntime',
      async () => undefined
    );
    const calls: string[] = [];
    const background = Promise.withResolvers<void>();
    t.mock.method(
      Wrapper.prototype,
      'getStreams',
      async function (this: Wrapper, _type: string, id: string) {
        const { addon } = this as unknown as { addon: Addon };
        calls.push(id + ' ' + addon.name);
        if (addon.name === 'backup') background.resolve();
        return [];
      }
    );
    const result = await engine.getStreams('tt1234567:1:1', 'series');
    assert.equal(result.success, true);
    await background.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [
      'tt1234567:1:1 primary',
      'tt1234567:1:2 primary',
      'tt1234567:1:2 backup',
    ]);
    assert.equal(engine.getStreamContext()?.id, 'tt1234567:1:1');
    assert.equal(engine.getUserData(), user);
  }
);
