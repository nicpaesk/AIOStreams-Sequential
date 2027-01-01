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
    | 'automatic'
    | 'manual'
    | 'ineligible'
    | 'stopped'
    | 'pending'
    | 'invalid'
    | 'hidden';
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
    entry.status === 'hidden' ||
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

type StoredBatch = Omit<BatchResults, 'streams'> & {
  streams: StreamWithAddon<AddonRef>[];
  dispositions: (Omit<AddonDispositionInfo, 'addon'> & { addon: AddonRef })[];
};

/** Only the version picker supplies temporary storage for speculative replies. */
export interface GroupPrefetch {
  expiresAt: number;
  start(work: Promise<StoredBatch & { totalTime: number }>): Promise<string>;
  read(ticket: string): Promise<StoredBatch & { totalTime: number }>;
}

/** Private server data. Never send the tickets or candidate lists to a client. */
export interface SequentialSnapshot {
  scope: string;
  nextGroup?: number;
  remaining: number;
  trace: GroupTrace[];
  prefetch?: { expiresAt: number; tickets: Record<number, string> };
  state?: StoredBatch & {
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
  loadBatch: (
    addons: Addon[],
    outcomes: AddonDispositionMap
  ) => Promise<BatchResults & { totalTime: number }>;
  processBatch: (
    batch: BatchResults & { totalTime: number }
  ) => Promise<BatchResults & { totalTime: number }>;
  prefetch?: GroupPrefetch;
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
    loadBatch,
    processBatch,
    previous,
    capture,
  } = request;
  const scope = capture || previous ? scopeOf(request) : '';
  const plan = groups.flatMap((group) => group.addons);
  const store =
    capture && userData.groups?.prefetch ? request.prefetch : undefined;
  if (previous && !!previous.prefetch !== !!store) throw new StaleGroupError();
  const hidden = store
    ? {
        expiresAt: previous?.prefetch?.expiresAt ?? store.expiresAt,
        tickets: { ...previous?.prefetch?.tickets },
      }
    : undefined;
  const key = (addon: Addon) => addon.instanceId ?? addon.manifestUrl;
  const indices = new Map(plan.map((addon, i) => [key(addon), i]));
  const reference = (addon: Addon): AddonRef => [
    indices.get(key(addon))!,
    addon.name,
  ];
  const storeBatch = (
    batch: BatchResults,
    outcomes: AddonDispositionMap
  ): StoredBatch => ({
    ...batch,
    streams: batch.streams.map((s) => mapAddons(s, reference)),
    dispositions: [...outcomes.values()]
      .filter((info) => info.disposition !== 'not_started')
      .map((info) => ({ ...info, addon: reference(info.addon) })),
  });
  const restore = ([index, name]: AddonRef): Addon => {
    const addon = plan[index];
    if (!addon) throw new StaleGroupError();
    return name === addon.name ? addon : { ...addon, name };
  };
  const restoreBatch = (batch: StoredBatch): BatchResults => {
    for (const info of batch.dispositions) {
      const addon = restore(info.addon);
      dispositions.set(addon.manifestUrl, { ...info, addon });
    }
    return {
      streams: batch.streams.map((s) => mapAddons(s, restore)),
      errors: batch.errors,
      statistics: batch.statistics,
    };
  };
  const trace: GroupTrace[] = groups.map(({ addons }, i) => ({
    group: i + 1,
    addons: addons.map((a) => a.name),
    status: !addons.length ? 'ineligible' : hidden ? 'hidden' : 'pending',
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
      trace[previous.nextGroup - 1]?.status !== (hidden ? 'hidden' : 'pending')
    ) {
      throw new StaleGroupError();
    }
    start = previous.nextGroup - 1;
    const saved = structuredClone(previous.state);
    for (let i = 0; i < start; i++)
      trace[i] = structuredClone(previous.trace[i]);
    filter.restoreBatches(saved.filter);
    // Re-check the live release blocklist before reusing prior batches.
    Object.assign(result, restoreBatch(saved));
    result.streams = await filter.filterBlocklisted(result.streams);
  }

  // Start all HTTP requests together. Only the visible batch can mutate filter
  // counters or feed media lookups, service wrapping, ranking and failover.
  const nextBatch = async (index: number) => {
    const group = index + 1;
    if (!store || !hidden) return loadBatch(groups[index].addons, dispositions);
    if (previous) {
      const ticket = hidden.tickets[group];
      if (!ticket || hidden.expiresAt <= Date.now())
        throw new StaleGroupError();
      const saved = await store.read(ticket);
      delete hidden.tickets[group];
      return { ...restoreBatch(saved), totalTime: saved.totalTime };
    }
    const first = loadBatch(groups[index].addons, dispositions);
    const queued = groups.slice(index + 1).map(async ({ addons }, offset) => {
      if (!addons.length) return;
      const outcomes: AddonDispositionMap = new Map();
      const work = loadBatch(addons, outcomes).then((batch) => ({
        ...storeBatch(batch, outcomes),
        totalTime: batch.totalTime,
      }));
      hidden.tickets[group + 1 + offset] = await store.start(work);
    });
    // Wait only for the storage handles, never for a hidden response.
    const [batch] = await Promise.all([first, ...queued]);
    return batch;
  };

  let previousStreams: ParsedStream[] = [];
  let previousTime = 0;
  let totalTime = 0;
  for (let i = start; i < groups.length; i++) {
    const { addons, condition } = groups[i];
    const entry = trace[i];
    if (!addons.length) continue;
    if (!previous && !hidden && i > 0) {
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

    const batch = await processBatch(await nextBatch(i));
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
    if (previous || hidden) break;
  }

  if (!capture) return result;
  const remaining = trace.filter(awaitingFetch);
  const sequential: SequentialSnapshot = {
    scope,
    prefetch: hidden,
    nextGroup: remaining[0]?.group,
    remaining: remaining.length,
    trace,
  };
  if (remaining.length) {
    // The final pipeline mutates streams. Save independent pre-pipeline data
    // and never append to a previous snapshot (a retry may still use it).
    sequential.state = structuredClone({
      ...storeBatch(result, dispositions),
      filter: filter.snapshotBatches(),
    });
  }
  return { ...result, sequential };
}
