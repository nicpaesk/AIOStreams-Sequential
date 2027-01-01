import { classifySearchIntent } from './search-intent.js';
import type { Catalog } from './dto.js';
import type { MetaPreview } from '../db/schemas.js';

export { directTitleId } from './search-intent.js';

export function aiCatalog(catalog: Catalog): boolean {
  // The explicit role also survives user renaming. Older AIOMetadata manifests
  // used this resource ID before the role was available.
  return (
    catalog.searchRole === 'ai' ||
    catalog.id === 'gemini.search' ||
    catalog.id.endsWith('.gemini.search')
  );
}

export function descriptiveSearch(term: string) {
  return classifySearchIntent(term) === 'descriptive';
}

export function* interleave(lists: MetaPreview[][]) {
  for (let rank = 0; ; rank++) {
    let drained = true;
    for (const list of lists) {
      if (rank >= list.length) continue;
      drained = false;
      yield list[rank];
    }
    if (drained) return;
  }
}

// Arrival order is irrelevant. Preserve the existing interleave among ordinary
// catalogs. AI can lead a descriptive request unless it is a literal title.
// Use the original provider's record for a duplicate, even if AI ranked it.
export function* orderedSearch(
  term: string,
  ordinary: MetaPreview[][],
  ai: MetaPreview[][],
  separateCollections: boolean,
  complete: boolean,
  titlesReady = complete
) {
  const split = (lists: MetaPreview[][]) =>
    separateCollections
      ? [
          ...lists.map((list) => list.filter((m) => !m.collection)),
          ...lists.map((list) => list.filter((m) => m.collection)),
        ]
      : lists;
  const regular = interleave(split(ordinary));
  // The first AI reply may precede a literal title from any ordinary addon.
  // Stream ordinary pages immediately while we wait for that evidence.
  if (!ai.length || !titlesReady) {
    yield* regular;
    return;
  }
  const intent = classifySearchIntent(term, ordinary, ai);
  if (intent === 'ordinary') {
    yield* regular;
    if (complete) yield* interleave(split(ai));
    return;
  }
  const key = (item: MetaPreview) => item.type + '|' + item.id;
  const titles = new Map<string, MetaPreview>();
  for (const item of interleave(ordinary)) {
    if (!item.collection && !titles.has(key(item))) titles.set(key(item), item);
  }
  const notices: MetaPreview[] = [];
  const suggestions: MetaPreview[] = [];
  const seen = new Set<string>();
  for (const item of interleave(split(ai))) {
    if (seen.has(key(item))) continue;
    seen.add(key(item));
    if (
      item.collection ||
      item.id.startsWith('aiom.error.') ||
      item.id.startsWith('aiostreamserror')
    ) {
      notices.push(item);
    } else if (intent === 'descriptive' || !titles.has(key(item))) {
      suggestions.push(titles.get(key(item)) ?? item);
    }
  }
  if (intent === 'ambiguous') {
    // At most one new suggestion after the first two distinct conventional
    // titles per row. A collection, series or duplicate never takes a movie slot.
    const counts = new Map<string, number>();
    const inserted = new Set<MetaPreview>();
    seen.clear();
    for (const item of regular) {
      yield item;
      if (item.collection || seen.has(key(item))) continue;
      seen.add(key(item));
      const count = (counts.get(item.type) ?? 0) + 1;
      counts.set(item.type, count);
      if (count === 2) {
        const extra = suggestions.find((s) => s.type === item.type);
        if (extra) {
          inserted.add(extra);
          yield extra;
        }
      }
    }
    for (const item of suggestions) if (!inserted.has(item)) yield item;
  } else {
    for (const [index, item] of suggestions.entries()) {
      yield item;
      // Keep conventional discoveries visible even for a long AI catalog.
      if (index % 2 === 1) {
        const next = regular.next();
        if (!next.done) yield next.value;
      }
    }
    yield* regular;
  }
  if (complete) yield* notices;
}
