import type { Addon, Group, ParsedStream, UserData } from '../db/schemas.js';
import { GroupConditionEvaluator } from '../parser/streamExpression.js';
import { createLogger, getSimpleTextHash } from '../utils/index.js';
import { FeatureControl } from '../utils/feature.js';
import type { StreamContext } from './context.js';
import type { AddonDispositionInfo, AddonDispositionMap } from './fetcher.js';
import type StreamFilter from './filterer.js';
import StreamDeduplicator from './deduplicator.js';
import StreamSorter from './sorter.js';

const logger = createLogger('sequential');

export class StaleGroupError extends Error {
  constructor() {
    super('The sequential search is stale or exhausted. Start a new search.');
    this.name = 'StaleGroupError';
  }
}

export interface GroupTrace {
  group: number;
  addons: string[];
  status:
    'automatic' | 'manual' | 'ineligible' | 'stopped' | 'pending' | 'invalid';
  count?: number;
  elapsedMs?: number;
}

interface BatchResults {
  streams: ParsedStream[];
  errors: { title: string; description: string }[];
  statistics: { title: string; description: string }[];
}

function awaitingFetch(entry: GroupTrace) {
  return (
    entry.status === 'pending' ||
    entry.status === 'stopped' ||
    entry.status === 'invalid'
  );
}

// Refer to the validated plan rather than repeating credentials, manifest URLs
// and preset options for every result. A nested AIOStreams addon can override
// the display name for each stream, including copies merged by deduplication.
type AddonRef = [index: number, name: string];
type StreamWithAddon<T> = Omit<ParsedStream, 'addon' | 'duplicates'> & {
  addon: T;
  duplicates?: { addon: T; service?: ParsedStream['service'] }[];
};

function mapAddons<A, B>(
  stream: StreamWithAddon<A>,
  convert: (addon: A) => B
): StreamWithAddon<B> {
  return {
    ...stream,
    addon: convert(stream.addon),
    duplicates: stream.duplicates?.map((copy) => ({
      ...copy,
      addon: convert(copy.addon),
    })),
  };
}

/** Private server data. Only nextGroup, remaining and trace may go to a client. */
export interface SequentialSnapshot {
  scope: string;
  nextGroup?: number;
  remaining: number;
  trace: GroupTrace[];
  state?: Omit<BatchResults, 'streams'> & {
    streams: StreamWithAddon<AddonRef>[];
    dispositions: (Omit<AddonDispositionInfo, 'addon'> & { addon: AddonRef })[];
    filter: ReturnType<StreamFilter['snapshotBatches']>;
  };
}

/** A preset may generate several addons. Route all its instances together. */
export function planGroups(groups: Group[], addons: Addon[]) {
  const owners = new Map<string, number>();
  const plan = groups.map((group, i) => {
    for (const id of group.addons) {
      // Imported or merged configurations can still contain duplicate assignments.
      if (!owners.has(id)) owners.set(id, i);
    }
    return { condition: group.condition, addons: [] as Addon[] };
  });
  for (const addon of addons) {
    plan[owners.get(addon.preset.id) ?? 0].addons.push(addon);
  }
  return plan;
}

interface SequentialRequest {
  userData: UserData;
  context: StreamContext;
  groups: ReturnType<typeof planGroups>;
  filter: StreamFilter;
  dispositions: AddonDispositionMap;
  fetchBatch: (
    addons: Addon[]
  ) => Promise<BatchResults & { totalTime: number }>;
  previous?: SequentialSnapshot;
  capture: boolean;
}

function scopeOf({ userData, context, groups }: SequentialRequest) {
  // Generated addon URLs and encrypted passwords can rotate between requests.
  // Keep the IP: early results can contain playback links bound to that IP.
  const { healthResults, encryptedPassword, ...config } = userData;
  return getSimpleTextHash(
    JSON.stringify([
      context.type,
      context.id,
      context.queryType,
      config,
      groups.map(({ addons }) =>
        addons.map((a) => [a.preset.id, a.instanceId ?? a.manifestUrl, a.name])
      ),
    ])
  );
}

async function conditionInputs(
  { userData, context, filter }: SequentialRequest,
  condition: string,
  previous: ParsedStream[],
  total: ParsedStream[]
) {
  if (!/\b(?:previousStreams|totalStreams)\b/.test(condition)) {
    return { previous: [], total: [] };
  }

  // Deduplication merges fields into winners. SEL can also mutate streams
  // (passthrough), so even legacy batch conditions need a private view.
  const copy = structuredClone({ previous, total });
  if (userData.groups?.conditionInput === 'batches') return copy;

  // Preview only local transformations. Service Wrap, failover, limits and
  // proxying remain in the final pipeline and are never run speculatively.
  const last = new Set(copy.previous);
  const unique = await new StreamDeduplicator(userData).deduplicate(copy.total);
  const sorted = await new StreamSorter(userData).sort(unique, context);
  const selected = await filter.previewStreamExpressions(sorted, context);
  const disabled = FeatureControl.disabledStreamTypes;
  const candidates = selected.filter((s) => !disabled.has(s.type));
  return { previous: candidates.filter((s) => last.has(s)), total: candidates };
}

export async function fetchSequential(
  request: SequentialRequest
): Promise<BatchResults & { sequential?: SequentialSnapshot }> {
  const {
    userData,
    context,
    groups,
    filter,
    dispositions,
    fetchBatch,
    previous,
    capture,
  } = request;
  const scope = capture || previous ? scopeOf(request) : '';
  const plan = groups.flatMap((group) => group.addons);
  const trace: GroupTrace[] = groups.map(({ addons }, i) => ({
    group: i + 1,
    addons: addons.map((a) => a.name),
    status: addons.length ? 'pending' : 'ineligible',
  }));
  const result: BatchResults = { streams: [], errors: [], statistics: [] };
  let start = 0;
  if (previous) {
    const remaining = previous.trace.filter(awaitingFetch);
    if (
      scope !== previous.scope ||
      !previous.state ||
      !previous.nextGroup ||
      previous.nextGroup !== remaining[0]?.group ||
      previous.remaining !== remaining.length ||
      previous.trace.length !== groups.length ||
      trace[previous.nextGroup - 1]?.status !== 'pending'
    ) {
      throw new StaleGroupError();
    }
    start = previous.nextGroup - 1;
    const saved = structuredClone(previous.state);
    const restore = ([index, name]: AddonRef): Addon => {
      const addon = plan[index];
      if (!addon) throw new StaleGroupError();
      return name === addon.name ? addon : { ...addon, name };
    };
    for (let i = 0; i < start; i++)
      trace[i] = structuredClone(previous.trace[i]);
    filter.restoreBatches(saved.filter);
    // Re-check the live release blocklist before reusing prior batches.
    result.streams = await filter.filterBlocklisted(
      saved.streams.map((s) => mapAddons(s, restore))
    );
    result.errors = saved.errors;
    result.statistics = saved.statistics;
    for (const info of saved.dispositions) {
      const addon = restore(info.addon);
      dispositions.set(addon.manifestUrl, { ...info, addon });
    }
  }

  let previousStreams: ParsedStream[] = [];
  let previousTime = 0;
  let totalTime = 0;
  for (let i = start; i < groups.length; i++) {
    const { addons, condition } = groups[i];
    const entry = trace[i];
    if (!addons.length) continue;
    if (!previous && i > 0) {
      try {
        const inputs = await conditionInputs(
          request,
          condition,
          previousStreams,
          result.streams
        );
        const evaluator = new GroupConditionEvaluator(
          inputs.previous,
          inputs.total,
          previousTime,
          totalTime,
          context.queryType,
          userData.healthResults
        );
        if (!(await evaluator.evaluate(condition))) {
          entry.status = 'stopped';
          break;
        }
      } catch {
        // A data-dependent expression can still fail after save-time checks.
        entry.status = 'invalid';
        logger.warn(
          { group: entry.group },
          'invalid sequential condition, keeping earlier results'
        );
        break;
      }
    }

    const batch = await fetchBatch(addons);
    entry.status = previous ? 'manual' : 'automatic';
    entry.count = batch.streams.length;
    entry.elapsedMs = batch.totalTime;
    result.streams.push(...batch.streams);
    result.errors.push(...batch.errors);
    result.statistics.push(...batch.statistics);
    previousStreams = batch.streams;
    previousTime = batch.totalTime;
    totalTime += batch.totalTime;
    // A user action consumes exactly one applicable group, even on empty/error.
    if (previous) break;
  }

  if (!capture) return result;
  const remaining = trace.filter(awaitingFetch);
  const sequential: SequentialSnapshot = {
    scope,
    nextGroup: remaining[0]?.group,
    remaining: remaining.length,
    trace,
  };
  if (remaining.length) {
    // The final pipeline mutates streams. Save independent pre-pipeline data
    // and never append to a previous snapshot (a retry may still use it).
    const key = (addon: Addon) => addon.instanceId ?? addon.manifestUrl;
    const indices = new Map(plan.map((addon, i) => [key(addon), i]));
    const reference = (addon: Addon): AddonRef => [
      indices.get(key(addon))!,
      addon.name,
    ];
    sequential.state = structuredClone({
      ...result,
      streams: result.streams.map((s) => mapAddons(s, reference)),
      dispositions: [...dispositions.values()]
        .filter((info) => info.disposition !== 'not_started')
        .map((info) => ({ ...info, addon: reference(info.addon) })),
      filter: filter.snapshotBatches(),
    });
  }
  return { ...result, sequential };
}
