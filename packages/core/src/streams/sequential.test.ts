import { before, mock, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import type { Addon, ParsedStream, UserData } from '../db/schemas.js';
import { Wrapper } from '../main/wrapper.js';
import { processStreams } from '../main/resources.js';
import { streamProcessors } from '../main/processors.js';
import type { AIOStreamsContext } from '../main/types.js';
import { GroupConditionEvaluator } from '../parser/streamExpression.js';
import { StreamContext } from './context.js';
import { StaleGroupError, type SequentialSnapshot } from './fetcher.js';
import type { GroupPrefetch } from './sequential.js';

before(async () => {
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  mock.method(SettingsRepository, 'getAll', async () => []);
  try {
    await settingsStore.initialise();
  } finally {
    mock.restoreAll();
  }
});

// Only the source responses and settings database are fixtures. Exercise the
// actual filter, deduplication, SEL, sorting and final processing stages.
function fixture(t: TestContext, conditions: string[]) {
  const calls: string[] = [];
  const addons = conditions.map((_, i): Addon => {
    const name = String.fromCharCode(65 + i);
    return {
      name,
      instanceId: name,
      preset: { type: 'custom', id: name, options: {} },
      manifestUrl: 'https://example.invalid/' + name + '/manifest.json',
      enabled: true,
      timeout: 1000,
    };
  });
  const user = {
    groups: {
      enabled: true,
      behaviour: 'sequential',
      groupings: addons.map(({ name }, i) => ({
        addons: [name],
        condition: conditions[i],
      })),
    },
    services: [],
    presets: [],
    sortCriteria: { global: [] },
  } as UserData;
  const empty = new Set<string>();
  const failed = new Set<string>();
  const filename = new Map<string, string>();
  t.mock.method(
    Wrapper.prototype,
    'getStreams',
    async function (
      this: Wrapper,
      _type: string,
      _id: string,
      refresh: boolean
    ) {
      const addon = (this as unknown as { addon: Addon }).addon;
      const id = addon.name;
      calls.push(id + (refresh ? '*' : ''));
      if (failed.has(id)) throw new Error('test failure');
      if (empty.has(id)) return [];
      return [
        {
          id,
          type: 'p2p',
          addon,
          filename: filename.get(id) ?? id + '.mkv',
          parsedFile: {
            languages: [],
            subtitles: [],
            visualTags: [],
            audioTags: [],
            audioChannels: [],
            resolution: id === 'A' ? '720p' : '1080p',
          },
        },
      ] as ParsedStream[];
    }
  );
  async function run(
    previous?: SequentialSnapshot,
    refresh = false,
    capture = true,
    id = 'fixture',
    prefetch?: GroupPrefetch
  ) {
    const ctx = {
      userData: user,
      addons,
      ...streamProcessors(user),
    } as AIOStreamsContext;
    const context = await StreamContext.create('movie', id, user);
    const result = await ctx.fetcher.fetch(
      addons,
      context,
      previous,
      refresh,
      capture,
      prefetch
    );
    const processed = await processStreams(ctx, result.streams, context);
    return {
      ...result,
      ids: processed.streams.map((s) => s.id),
      stats: ctx.filterer.getFilterStatistics(),
    };
  }
  return { calls, addons, user, run, failed, empty, filename };
}

function groupStore(): GroupPrefetch {
  const pending = new Map<string, Parameters<GroupPrefetch['start']>[0]>();
  return {
    expiresAt: Date.now() + 600_000,
    async start(work) {
      const ticket = String(pending.size);
      pending.set(ticket, work);
      return ticket;
    },
    async read(ticket) {
      const work = pending.get(ticket);
      if (!work) throw new StaleGroupError();
      return JSON.parse(JSON.stringify(await work));
    },
  };
}

test('prefetch requires opt-in and a picker, not just automatic sequential conditions', async (t) => {
  const f = fixture(t, ['true', 'false', 'true']);
  const store = groupStore();
  await f.run(undefined, false, true, 'fixture', store);
  f.user.groups!.prefetch = true;
  await f.run();
  await f.run(undefined, false, false, 'fixture', store);
  assert.deepEqual(f.calls, ['A', 'A', 'A']);
});

test('hidden replies are kept out of results, errors and filter statistics until requested', async (t) => {
  const f = fixture(t, ['true', 'true', 'false', 'true']);
  f.user.groups!.prefetch = true;
  f.failed.add('B');
  f.user.excludedResolutions = ['1080p'];
  const store = groupStore();
  const run = (step?: SequentialSnapshot) =>
    f.run(step, false, true, 'fixture', store);
  const initial = await run();
  assert.deepEqual(f.calls, ['A', 'B', 'C', 'D']);
  assert.deepEqual(initial.ids, ['A']);
  assert.deepEqual(
    initial.sequential?.trace.map((r) => r.status),
    ['automatic', 'hidden', 'hidden', 'hidden']
  );
  assert.equal(initial.errors.length, 0);
  assert.equal(initial.sequential?.state?.dispositions.length, 1);
  assert.equal(initial.sequential?.state?.streams.length, 1);
  const b = await run(initial.sequential);
  assert.equal(b.errors.length, 1);
  assert.equal(b.sequential?.nextGroup, 3);
  assert.deepEqual(initial.stats, b.stats);
  const c = await run(b.sequential);
  assert.notDeepEqual(c.stats, initial.stats);
  assert.deepEqual(c.ids, ['A']);
  assert.equal(c.sequential?.nextGroup, 4);
  const d = await run(c.sequential);
  assert.equal(d.sequential?.remaining, 0);
  assert.deepEqual(f.calls, ['A', 'B', 'C', 'D']);
});

test('an expired or lost hidden batch never reissues the provider request', async (t) => {
  const f = fixture(t, ['true', 'true']);
  f.user.groups!.prefetch = true;
  const store = groupStore();
  const first = await f.run(undefined, true, true, 'fixture', store);
  const step = first.sequential!;
  await assert.rejects(f.run(step), StaleGroupError);
  await assert.rejects(
    f.run(step, false, true, 'fixture', groupStore()),
    StaleGroupError
  );
  step.prefetch!.expiresAt = Date.now() - 1;
  await assert.rejects(
    f.run(step, false, true, 'fixture', store),
    StaleGroupError
  );
  assert.deepEqual(f.calls, ['A*', 'B*']);
});

test('rejects invalid conditional branches for each media type and result state', async () => {
  for (const type of ['movie', 'series', 'anime.movie', 'anime.series']) {
    for (const count of [0, 1]) {
      const guard =
        "queryType == '" + type + "' and count(previousStreams) == " + count;
      await assert.rejects(
        GroupConditionEvaluator.testEvaluate(guard + ' ? 123 : true'),
        /boolean/
      );
      await assert.rejects(
        GroupConditionEvaluator.testEvaluate(guard + ' ? count(42) > 0 : true'),
        /evaluated/
      );
    }
  }
  assert.equal(
    await GroupConditionEvaluator.testEvaluate('count(previousStreams) == 0'),
    true
  );
});

for (const condition of ['count(42) > 0', '123', '']) {
  test(
    'invalid saved condition keeps earlier streams: ' +
      JSON.stringify(condition),
    async (t) => {
      const f = fixture(t, ['false', condition, 'true']);
      const result = await f.run();
      assert.deepEqual(result.ids, ['A']);
      assert.deepEqual(f.calls, ['A']);
      assert.deepEqual(
        result.sequential?.trace.map((t) => t.status),
        ['automatic', 'invalid', 'pending']
      );
    }
  );
}

test('skips unavailable groups and keeps the last applicable batch and timings', async (t) => {
  const f = fixture(t, [
    'true',
    'false',
    'count(previousStreams) == 1 and previousGroupTimeTaken == totalTimeTaken',
  ]);
  f.addons[1].mediaTypes = ['series'];
  const result = await f.run();
  assert.deepEqual(f.calls, ['A', 'C']);
  assert.deepEqual(
    result.sequential?.trace.map((t) => t.status),
    ['automatic', 'ineligible', 'automatic']
  );
  assert.equal(result.sequential?.remaining, 0);
  assert.equal(result.sequential?.state, undefined);
});

test('one owner per preset including generated instances, unassigned defaults to group 1', async (t) => {
  const f = fixture(t, ['true', 'true', 'false']);
  f.user.groups!.groupings![0].addons = [];
  f.user.groups!.groupings![2].addons = ['B'];
  f.addons.push({
    ...f.addons[1],
    name: 'B2',
    instanceId: 'B2',
    manifestUrl: 'https://example.invalid/b2/manifest.json',
  });
  const result = await f.run();
  assert.deepEqual(f.calls, ['A', 'C', 'B', 'B2']);
  assert.deepEqual(
    result.sequential?.trace.map((t) => t.status),
    ['automatic', 'automatic', 'ineligible']
  );
});

test('late required SEL opens a fallback without counting speculative removals twice', async (t) => {
  const f = fixture(t, ['true', 'count(previousStreams) == 0']);
  f.user.requiredStreamExpressions = [
    { enabled: true, expression: "resolution(streams, '1080p')" },
  ];
  const result = await f.run();
  assert.deepEqual(result.ids, ['B']);
  assert.equal(result.stats.removed.requiredFilterCondition.total, 1);
  f.user.groups!.conditionInput = 'batches';
  assert.deepEqual((await f.run()).ids, []);
  assert.deepEqual(f.calls, ['A', 'B', 'A']);
});

test('late excluded SEL counts only surviving candidates', async (t) => {
  const f = fixture(t, ['true', 'count(totalStreams) == 0']);
  f.user.excludedStreamExpressions = [
    { enabled: true, expression: "resolution(streams, '720p')" },
  ];
  const result = await f.run();
  assert.deepEqual(result.ids, ['B']);
  assert.equal(result.stats.removed.excludedFilterCondition.total, 1);
});

test('deduplicates across batches before checking totalStreams', async (t) => {
  const f = fixture(t, ['true', 'true', 'count(totalStreams) < 2']);
  f.filename.set('B', 'A.mkv');
  f.user.deduplicator = {
    enabled: true,
    keys: ['filename'],
    p2p: 'single_result',
  };
  const result = await f.run();
  assert.deepEqual(result.ids, ['A', 'C']);
  assert.equal(result.streams[0].duplicates?.length, 1);
  f.user.groups!.conditionInput = 'batches';
  assert.deepEqual((await f.run()).ids, ['A']);
});

test('a configured filename dedup winner still takes precedence over late SEL on conflicting metadata', async (t) => {
  const f = fixture(t, ['true', 'count(previousStreams) == 0']);
  f.filename.set('B', 'A.mkv');
  f.user.deduplicator = {
    enabled: true,
    keys: ['filename'],
    p2p: 'single_result',
  };
  f.user.requiredStreamExpressions = [
    { enabled: true, expression: "resolution(streams, '1080p')" },
  ];
  const result = await f.run();
  assert.deepEqual(f.calls, ['A', 'B']);
  assert.deepEqual(result.ids, []);
});

test('manual expansion reuses earlier streams and consumes exactly one applicable group', async (t) => {
  const f = fixture(t, ['true', 'false', 'false', 'true']);
  f.addons[1].mediaTypes = ['series'];
  const first = await f.run();
  assert.equal(first.sequential?.nextGroup, 3);
  assert.equal(first.sequential?.remaining, 2);
  assert.deepEqual(
    first.sequential?.trace.map((t) => t.status),
    ['automatic', 'ineligible', 'stopped', 'pending']
  );
  assert.doesNotMatch(
    JSON.stringify(first.sequential?.trace),
    /manifest|https|preset|instanceId/
  );
  first.streams[0].filename = 'changed-after-fetch';
  const saved = JSON.stringify(first.sequential);
  const expanded = await f.run(JSON.parse(saved));
  assert.deepEqual(expanded.ids, ['A', 'C']);
  assert.equal(expanded.streams[0].filename, 'A.mkv');
  assert.equal(expanded.statistics.length, 2);
  assert.equal(expanded.sequential?.nextGroup, 4);
  assert.equal(expanded.sequential?.remaining, 1);
  assert.equal(expanded.sequential?.trace[2].status, 'manual');
  assert.equal(JSON.stringify(first.sequential), saved);
  const last = await f.run(expanded.sequential);
  assert.deepEqual(last.ids, ['A', 'C', 'D']);
  assert.equal(last.sequential?.nextGroup, undefined);
  assert.equal(last.sequential?.remaining, 0);
  await assert.rejects(f.run(last.sequential), StaleGroupError);
  assert.deepEqual(f.calls, ['A', 'C', 'D']);
});

test('error and empty answers advance manual search without losing prior results', async (t) => {
  const f = fixture(t, ['true', 'false', 'true', 'true']);
  f.failed.add('B');
  f.empty.add('C');
  const first = await f.run();
  const second = await f.run(first.sequential);
  assert.equal(second.errors.length, 1);
  assert.equal(second.sequential?.nextGroup, 3);
  const third = await f.run(second.sequential);
  assert.equal(third.errors.length, 1);
  assert.equal(third.sequential?.nextGroup, 4);
  const last = await f.run(third.sequential);
  assert.deepEqual(last.ids, ['A', 'D']);
  assert.deepEqual(f.calls, ['A', 'B', 'C', 'D']);
});

test('rejects stale targets, settings, plans and disabled strategies before contacting sources', async (t) => {
  const f = fixture(t, ['true', 'false']);
  const { sequential } = await f.run();
  await assert.rejects(
    f.run(sequential, false, true, 'other'),
    StaleGroupError
  );
  await assert.rejects(f.run(sequential, true), StaleGroupError);
  f.user.preferredLanguages = ['English'];
  await assert.rejects(f.run(sequential), StaleGroupError);
  delete f.user.preferredLanguages;
  f.addons[1].mediaTypes = ['series'];
  await assert.rejects(f.run(sequential), StaleGroupError);
  delete f.addons[1].mediaTypes;
  f.user.groups!.enabled = false;
  await assert.rejects(f.run(sequential), StaleGroupError);
  assert.deepEqual(f.calls, ['A']);
});

test('refresh bypasses source cache and opt-out does not capture continuation state', async (t) => {
  const f = fixture(t, ['true', 'true', 'false']);
  const result = await f.run(undefined, true, false);
  assert.equal(result.sequential, undefined);
  assert.deepEqual(f.calls, ['A*', 'B*']);
});

test('parallel runtime errors obey Stop without losing group 1', async (t) => {
  const f = fixture(t, ['true', 'count(42)', 'true']);
  f.user.groups!.behaviour = 'parallel';
  const result = await f.run();
  assert.deepEqual(result.ids, ['A']);
  assert.equal(result.sequential, undefined);
  assert.deepEqual(f.calls, ['A', 'B', 'C']);
});

test('snapshot survives credential rotation and restores names and duplicates without storing addon options', async (t) => {
  const f = fixture(t, ['true', 'true', 'false']);
  f.user.groups!.groupings = [
    { addons: ['A', 'B'], condition: 'true' },
    { addons: ['C'], condition: 'false' },
  ];
  f.user.deduplicator = {
    enabled: true,
    keys: ['filename'],
    p2p: 'single_result',
  };
  f.filename.set('B', 'A.mkv');
  f.user.encryptedPassword = 'first-password';
  f.user.healthResults = { primary: false };
  f.addons[0].preset.options.private = 'private-addon-setting';
  const first = await f.run();
  assert.equal(first.sequential?.state?.streams[0].duplicates?.length, 1);
  const saved = JSON.stringify(first.sequential);
  assert.doesNotMatch(
    saved,
    /private-addon-setting|first-password|manifest\.json/
  );
  f.user.encryptedPassword = 'second-password';
  f.user.healthResults = { primary: true };
  f.addons[0].manifestUrl = 'https://example.invalid/rotated/manifest.json';
  const last = await f.run(JSON.parse(saved));
  assert.deepEqual(last.ids, ['A', 'C']);
  assert.equal(last.streams[0].addon.manifestUrl, f.addons[0].manifestUrl);
  assert.equal(last.streams[0].duplicates?.[0].addon.name, 'B');
  assert.equal(
    last.dispositions.get(f.addons[0].manifestUrl)?.disposition,
    'merged'
  );
  assert.deepEqual(f.calls, ['A', 'B', 'C']);
});

test('continues to re-evaluate batch-only inclusions after a manual step', async (t) => {
  const f = fixture(t, ['true', 'false']);
  f.user.requiredResolutions = ['1080p'];
  f.user.includedStreamExpressions = [
    {
      enabled: true,
      expression: 'count(streams) == 1 ? streams : slice(streams, 0, 0)',
    },
  ];
  const first = await f.run();
  assert.deepEqual(first.ids, ['A']);
  const next = await f.run(JSON.parse(JSON.stringify(first.sequential)));
  assert.deepEqual(next.ids, ['B']);
  assert.equal(next.stats.removed.includedExpressionReevaluation.total, 1);
});

test('refuses to reuse prior playback links after an IP change', async (t) => {
  const f = fixture(t, ['true', 'false']);
  f.user.ip = '192.0.2.1';
  const first = await f.run();
  f.user.ip = '192.0.2.2';
  await assert.rejects(f.run(first.sequential), StaleGroupError);
  assert.deepEqual(f.calls, ['A']);
});

test('dynamic fetching still takes precedence over saved sequential groups', async (t) => {
  const f = fixture(t, ['true', 'false']);
  f.user.dynamicAddonFetching = { enabled: true, condition: 'false' };
  const result = await f.run();
  assert.equal(result.sequential, undefined);
  assert.deepEqual(f.calls, ['A', 'B']);
});

test('preview mutations do not leak through a failed condition', async (t) => {
  const f = fixture(t, ['true', 'count(passthrough(previousStreams)) == 0']);
  const result = await f.run();
  assert.equal(result.streams[0].passthrough, undefined);
  assert.deepEqual(f.calls, ['A']);
  assert.equal(result.sequential?.trace[1].status, 'stopped');
});
