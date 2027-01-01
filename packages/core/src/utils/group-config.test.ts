import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import { before, mock, test } from 'node:test';
import '../index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import type { UserData } from '../db/schemas.js';
import { applyMigrations, mergeConfigs, validateConfig } from './config.js';
import {
  fetchingStrategy,
  groupConfigIssues,
  pruneGroupAssignments,
  unassignedPresets,
} from './group-config.js';

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  try {
    await settingsStore.initialise();
  } finally {
    mock.restoreAll();
  }
});

function config(condition = 'count(totalStreams) < 4'): UserData {
  return {
    presets: ['a', 'b'].map((instanceId) => ({
      type: 'torrentio',
      instanceId,
      enabled: false, // validate options but never request remote manifests
      options: {
        name: instanceId,
        timeout: 10000,
        useMultipleInstances: false,
      },
    })),
    sortCriteria: { global: [] },
    formatter: { id: 'gdrive' },
    groups: {
      behaviour: 'sequential',
      groupings: [
        { addons: ['a'], condition: 'true' },
        { addons: ['b'], condition },
      ],
    },
  };
}

test('editor and server agree on imports, legacy array migration and explicit modes', async () => {
  const data = config();
  strictEqual(fetchingStrategy(await validateConfig(data)), 'groups');
  const migrated = applyMigrations({ ...data, groups: data.groups!.groupings });
  strictEqual(fetchingStrategy(migrated), 'groups');
  strictEqual(migrated.groups?.behaviour, 'parallel');
  data.groups!.enabled = false;
  strictEqual(fetchingStrategy(data), 'default');
  data.dynamicAddonFetching = { enabled: true, condition: 'true' };
  strictEqual(fetchingStrategy(data), 'dynamic');
});

test('condition input is opt-in for legacy batches', async () => {
  const data = config();
  strictEqual((await validateConfig(data)).groups?.conditionInput, undefined);
  for (const value of ['candidates', 'batches'] as const) {
    data.groups!.conditionInput = value;
    strictEqual((await validateConfig(data)).groups?.conditionInput, value);
  }
  await rejects(
    validateConfig({
      ...data,
      groups: { ...data.groups, conditionInput: 'other' },
    }),
    /conditionInput/
  );
});

test('prefetch is optional, strictly boolean and preserves automatic search settings', async () => {
  const data = config('false');
  strictEqual((await validateConfig(data)).groups?.prefetch, undefined);
  data.groups!.conditionInput = 'batches';
  for (const prefetch of [true, false]) {
    data.groups!.prefetch = prefetch;
    deepStrictEqual((await validateConfig(data)).groups, data.groups);
  }
  await rejects(
    validateConfig({ ...data, groups: { ...data.groups, prefetch: 'false' } }),
    /prefetch/
  );
});

test('prefetch keeps validating conditions for clients that use automatic search', async () => {
  const data = config('123');
  data.groups!.prefetch = true;
  await rejects(validateConfig(data), /Group 2.*boolean/);
});

test('an implicit first group works only when unassigned presets exist', async () => {
  const data = config();
  data.groups!.groupings![0].addons = [];
  deepStrictEqual(
    unassignedPresets(data).map((p) => p.instanceId),
    ['a']
  );
  await validateConfig(data);
  data.groups!.groupings![1].addons.push('a');
  await rejects(validateConfig(data), /Group 1: Select an addon/);
  data.groups!.groupings = [];
  strictEqual(fetchingStrategy(data), 'default');
  data.groups!.enabled = true;
  await rejects(validateConfig(data), /Add a group/);
});

test('reject duplicate and obsolete assignments on save, repair old saved configs on read', async () => {
  const data = config();
  data.groups!.groupings![1].addons = ['a', 'b'];
  await rejects(validateConfig(data), /Group 2: .*group 1/);
  const loaded = await validateConfig(data, {
    skipErrorsFromAddonsOrProxies: true,
  });
  deepStrictEqual(loaded.groups?.groupings?.[1].addons, ['b']);
  data.groups!.groupings![1].addons = ['b', 'b'];
  await rejects(validateConfig(data), /appears twice/);
  data.groups!.groupings![1].addons = ['missing'];
  await rejects(validateConfig(data), /Group 2: .*missing addon/);
  strictEqual(groupConfigIssues(data, true).length, 0);
});

test('uninstalling an addon removes its empty row and eventually disables an empty strategy', () => {
  const data = config();
  for (const id of ['b', 'a']) {
    data.presets = data.presets.filter((p) => p.instanceId !== id);
    pruneGroupAssignments(data, (value) => value !== id);
    strictEqual(data.groups?.groupings?.length, data.presets.length);
    deepStrictEqual(groupConfigIssues(data), []);
  }
  strictEqual(fetchingStrategy(data), 'default');
});

test('removing the only implicit member clears the empty group too', () => {
  const data = config();
  data.groups!.groupings![0].addons = [];
  data.presets = data.presets.slice(1);
  pruneGroupAssignments(data, (id) => id !== 'a');
  deepStrictEqual(
    data.groups!.groupings!.map(({ addons }) => addons),
    [['b']]
  );
});

test('inactive drafts and hidden first-row conditions survive save without blocking it', async () => {
  const data = config();
  const rows = data.groups!.groupings!;
  rows[0].condition = 'health("gone")';
  strictEqual(
    (await validateConfig(structuredClone(data))).groups?.groupings?.[0]
      .condition,
    rows[0].condition
  );
  rows.push({ addons: [], condition: '' });
  rows[1].condition = 'health("gone")';
  data.groups!.enabled = false;
  deepStrictEqual(
    (await validateConfig(structuredClone(data))).groups?.groupings,
    rows
  );
  data.groups!.enabled = true;
  await rejects(validateConfig(structuredClone(data)), /Group 3/);
  rows.pop();
  await rejects(validateConfig(data), /health check "gone"/);
});

test('validate all query types with both empty and populated results', async () => {
  for (const type of ['movie', 'series', 'anime.movie', 'anime.series']) {
    await rejects(
      validateConfig(config(`queryType == "${type}" ? 1 : true`)),
      /Group 2.*boolean/
    );
  }
  await rejects(
    validateConfig(config('queryType == "movie" or missingName == 1')),
    /missingName/
  );
  await rejects(
    validateConfig(config('count(totalStreams) == 0 ? true : 123')),
    /Group 2.*boolean/
  );
});

test('the entire fetching strategy follows the Addons inheritance setting', () => {
  const parent = config();
  parent.groups!.enabled = false;
  parent.dynamicAddonFetching = { enabled: true, condition: 'true' };
  const child = config();
  child.groups!.enabled = true;
  child.dynamicAddonFetching = { enabled: false };
  for (const presets of ['inherit', 'extend', 'override']) {
    child.parentConfig = {
      mergeStrategies: { presets, misc: 'inherit' },
    } as UserData['parentConfig'];
    const merged = mergeConfigs(parent, child);
    strictEqual(
      fetchingStrategy(merged),
      presets === 'inherit' ? 'dynamic' : 'groups'
    );
    strictEqual(merged.dynamicAddonFetching?.enabled, presets === 'inherit');
  }
  delete child.groups;
  delete child.dynamicAddonFetching;
  child.parentConfig!.mergeStrategies!.presets = 'extend';
  strictEqual(fetchingStrategy(mergeConfigs(parent, child)), 'dynamic');
});
