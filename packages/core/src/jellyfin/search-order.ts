import type { Catalog } from './dto.js';
import type { MetaPreview } from '../db/schemas.js';

export function aiCatalog(catalog: Catalog): boolean {
  // The explicit role also survives user renaming. Older AIOMetadata manifests
  // used this resource ID before the role was available.
  return (
    catalog.searchRole === 'ai' ||
    catalog.id === 'gemini.search' ||
    catalog.id.endsWith('.gemini.search')
  );
}

export function directTitleId(term: string): boolean {
  return /^(?:(?:imdb[:\s]*)?tt\d+|tmdb[:\s]+(?:movie[:\s]+|tv[:\s]+)?\d+)$/i.test(
    term.trim()
  );
}

function normalized(text: string) {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Require a request for recommendations, a comparison or a plot description.
// Length, a typo, a bare topic or the word "movie" alone are weak evidence.
const description = [
  /^(?:show me |find me |i want |i m looking for )?(?:a |an |some )?(?:movies?|films?|shows?|series|tv shows?) (?:like|similar to|about|where|in which|that|featuring|with|set in|based on) .+/u,
  /^(?:recommend|suggest|find|give me|looking for|i m looking for|i want to watch) (?:.+ )?(?:films?|movies?|shows?|series|something)(?: .+)?$/u,
  /^(?:something|what) (?:.+ )?to watch .+/u,
  /^(?:films?|series?) (?:comme|similaires? a|sur|ou|dans (?:lequel|laquelle)|qui parlent de) .+/u,
  /^(?:peliculas?|series?|filmes?|film|filme) (?:como|similares? a|parecidas? a|sobre|donde|em que|come|simili a|in cui|wie|ahnlich wie|uber) .+/u,
  /^(?:фильмы|сериалы) (?:как|про|о|где|похожие на) .+/u,
];

export function descriptiveSearch(term: string) {
  const text = normalized(term);
  return description.some((pattern) => pattern.test(text));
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
  complete: boolean
) {
  const split = (lists: MetaPreview[][]) =>
    separateCollections
      ? [
          ...lists.map((list) => list.filter((m) => !m.collection)),
          ...lists.map((list) => list.filter((m) => m.collection)),
        ]
      : lists;
  const regular = interleave(split(ordinary));
  if (!ai.length) {
    yield* regular;
    return;
  }
  const query = normalized(term);
  const descriptive =
    descriptiveSearch(term) &&
    !ordinary.some((list) =>
      list.some(
        (item) =>
          !item.collection && item.name && normalized(item.name) === query
      )
    );
  if (!descriptive) {
    yield* regular;
    // A fast AI response cannot preempt a slower exact movie search.
    if (complete) yield* interleave(split(ai));
    return;
  }
  const key = (item: MetaPreview) => item.type + '|' + item.id;
  const titles = new Map<string, MetaPreview>();
  for (const item of interleave(ordinary)) {
    if (!item.collection && !titles.has(key(item))) titles.set(key(item), item);
  }
  const notices: MetaPreview[] = [];
  let count = 0;
  for (const item of interleave(split(ai))) {
    // Don't promote an addon's error card over real titles.
    if (
      item.id.startsWith('aiom.error.') ||
      item.id.startsWith('aiostreamserror')
    ) {
      notices.push(item);
      continue;
    }
    yield titles.get(key(item)) ?? item;
    // Keep conventional discoveries visible even for a long AI catalog.
    if (++count % 2 === 0) {
      const next = regular.next();
      if (!next.done) yield next.value;
    }
  }
  yield* regular;
  if (complete) yield* notices;
}
