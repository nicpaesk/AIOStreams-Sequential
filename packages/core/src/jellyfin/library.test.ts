import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import { before, mock, test } from 'node:test';
import '../index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import {
  MetaPreviewSchema,
  type Addon,
  type MetaPreview,
} from '../db/schemas.js';
import type { AIOStreams } from '../main/index.js';
import { withQualifiedCollection } from '../main/catalog.js';
import { Wrapper } from '../main/wrapper.js';
import { Cache } from '../utils/cache.js';
import { buildContentItem, type Catalog } from './dto.js';
import {
  collectionMembers,
  exposedCatalogs,
  searchCatalogs,
} from './library.js';

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  try {
    await settingsStore.initialise();
  } finally {
    mock.restoreAll();
  }
});

const search: Catalog = {
  id: 'list.search',
  name: 'Search',
  type: 'movie',
  extra: [{ name: 'search', isRequired: true }],
};
const source: Catalog = {
  id: 'list.members',
  name: 'Members',
  type: 'movie',
  extra: [{ name: 'genre', isRequired: true }, { name: 'skip' }],
};
const movie = { id: 'film', type: 'movie', name: 'Film' };
const series = { id: 'show', type: 'series', name: 'Show' };
const card = { id: 'group', name: 'Group', type: 'movie', collection: {} };

function catalogs(get: (id: string, extras?: string) => MetaPreview[]) {
  return {
    getCatalogs: () => [search, source],
    getUserData: () => ({ uuid: 'collection-test' }),
    findAddonCatalog: (type: string, id: string) =>
      type === source.type && id === source.id ? source : undefined,
    getCatalog: async (_type: string, id: string, extras?: string) => ({
      data: get(id, extras),
    }),
  } as unknown as AIOStreams;
}

test('one addon search returns a movie, a series and one distinct box set', async () => {
  const calls: string[] = [];
  const engine = catalogs((id, extras) => {
    calls.push(id + '?' + extras);
    return [card, movie, series, card];
  });
  const result = await searchCatalogs(
    engine,
    'a b',
    48,
    ['movie', 'series'],
    undefined,
    new Set(['movie', 'series', 'boxset'])
  );
  deepStrictEqual(calls, ['list.search?search=a%20b']);
  deepStrictEqual(result, [movie, card, series]);
  const ctx = {
    uuid: 'test',
    serverId: 'test',
    userId: 'test',
    markUnaired: false,
    listVersions: false,
  };
  const built = result.map(
    (entry) => buildContentItem(ctx, entry, { boxset: !!entry.collection }).Type
  );
  deepStrictEqual(built, ['Movie', 'BoxSet', 'Series']);
});

test('requested Jellyfin type is selected before the search limit', async () => {
  for (const [type, first, expected] of [
    ['boxset', movie, card],
    ['movie', card, movie],
  ] as const) {
    const result = await searchCatalogs(
      catalogs(() => [first, expected]),
      'query',
      1,
      ['movie'],
      undefined,
      new Set([type])
    );
    deepStrictEqual(result, [expected]);
  }
});

test('adding collections cannot move a movie down or change which addon supplies it', async () => {
  const first = { ...search, id: 'first' };
  const second = { ...search, id: 'second' };
  const next = { ...movie, id: 'next' };
  const duplicate = { ...movie, name: 'Lower priority metadata' };
  const title = { ...movie, id: 'another' };
  const calls: string[] = [];
  let includeCollections = false;
  const engine = catalogs((id) => {
    calls.push(id);
    if (id === second.id) return [duplicate, title];
    return includeCollections
      ? [card, movie, { ...card, id: 'more' }, next, series]
      : [movie, next, series];
  });
  engine.getCatalogs = () => [first, second];
  const query = () =>
    searchCatalogs(
      engine,
      'query',
      144,
      ['movie', 'series'],
      undefined,
      new Set(['movie', 'series', 'boxset'])
    );
  const before = await query();
  includeCollections = true;
  const after = await query();
  deepStrictEqual(calls, ['first', 'second', 'first', 'second']);
  deepStrictEqual(
    after.filter((m) => !m.collection),
    before
  );
  deepStrictEqual(
    after.filter((m) => m.type === 'movie' && !m.collection),
    [movie, next, title]
  );
  deepStrictEqual(
    after.filter((m) => m.collection).map((m) => m.id),
    ['group', 'more']
  );
});

test('collections never displace a displayed title across saturated catalogs', async () => {
  const feeds = ['a', 'b'].map((id) => ({ ...search, id }));
  const entries = (base: MetaPreview, id: string) =>
    Array.from({ length: 60 }, (_, i) => ({ ...base, id: id + base.id + i }));
  let added = false;
  const engine = catalogs((id) => [
    ...(added && id === 'a' ? entries(card, id) : []),
    ...entries(movie, id),
    ...entries(series, id),
  ]);
  engine.getCatalogs = () => feeds;
  const query = (limit = 144) =>
    searchCatalogs(
      engine,
      'query',
      limit,
      ['movie', 'series'],
      undefined,
      new Set(['movie', 'series', 'boxset'])
    );
  const before = await query();
  added = true;
  const after = await query();
  const titles = (list: MetaPreview[]) => list.filter((m) => !m.collection);
  deepStrictEqual(titles(after), before.slice(0, 96));
  for (const type of ['movie', 'series']) {
    const row = (list: MetaPreview[]) =>
      titles(list).filter((m) => m.type === type);
    deepStrictEqual(row(after), row(before).slice(0, 48));
  }
  deepStrictEqual(await query(17), after.slice(0, 17));
});

test('a source with a required genre stays off Home and is never probed unfiltered', async () => {
  const calls: (string | undefined)[] = [];
  const engine = catalogs((_id, extras) => {
    calls.push(extras);
    if (extras === 'genre=rare') return [movie];
    if (extras === 'genre=rare&skip=1') return [{ ...movie, id: 'unseen' }];
    return [];
  });
  const meta = withQualifiedCollection(
    { addons: [], manifests: {} },
    'list',
    MetaPreviewSchema.parse({
      ...card,
      collection: {
        sources: [
          {
            type: 'movie',
            catalogId: 'members',
            genre: 'rare',
            containsCollections: false,
          },
        ],
      },
    })
  );
  deepStrictEqual(exposedCatalogs(engine), []);
  const children = await collectionMembers(engine, meta, {
    startIndex: 0,
    limit: 1,
    kinds: ['movie'],
    collectionsOnly: true,
  });
  deepStrictEqual(children.items, []);
  deepStrictEqual(calls, []);
  const page = await collectionMembers(engine, meta, {
    startIndex: 0,
    limit: 1,
    kinds: ['movie'],
    select: (items) => items.filter((item) => item.id !== movie.id),
  });
  deepStrictEqual(calls, ['genre=rare', 'genre=rare&skip=1']);
  strictEqual(page.items[0]?.id, 'unseen');
});

const scoped = {
  collection: {
    sources: [{ type: 'movie', catalogId: source.id, genre: 'rare' }],
  },
};

test('a genre-only source can contain a child collection after the first page', async () => {
  const calls: (string | undefined)[] = [];
  const engine = catalogs((_id, extras) => {
    calls.push(extras);
    if (extras === 'genre=rare') return [movie];
    if (extras === 'genre=rare&skip=1') return [card];
    return [];
  });
  const opts = {
    startIndex: 0,
    limit: 1,
    collectionsOnly: true,
    select: (items: MetaPreview[]) => items.filter((m) => m.collection),
  };
  const bad = {
    collection: { sources: [{ type: 'movie', catalogId: source.id }] },
  };
  for (const collectionsOnly of [true, false]) {
    const empty = await collectionMembers(engine, bad, {
      ...opts,
      collectionsOnly,
    });
    deepStrictEqual(empty.items, []);
  }
  deepStrictEqual(calls, []);
  const nested = await collectionMembers(engine, scoped, opts);
  deepStrictEqual(nested.items, [card]);
  deepStrictEqual(calls, ['genre=rare', 'genre=rare&skip=1']);
});

test('mixed search reserves slots for late shows and collections in the same addon reads', async () => {
  const feeds = Array.from({ length: 4 }, (_, n) => ({
    ...search,
    id: 'feed' + n,
  }));
  const calls: string[] = [];
  const engine = catalogs((id) => {
    calls.push(id);
    const films = Array.from({ length: 40 }, (_, n) => ({
      ...movie,
      id: id + '-' + n,
    }));
    return id === 'feed0' ? [...films, series, card] : films;
  });
  engine.getCatalogs = () => feeds;
  const query = (limit: number) =>
    searchCatalogs(
      engine,
      'query',
      limit,
      ['movie', 'series'],
      undefined,
      new Set(['movie', 'series', 'boxset'])
    );
  const result = await query(144);
  deepStrictEqual(
    calls.sort(),
    feeds.map((c) => c.id)
  );
  strictEqual(result.length, 144);
  strictEqual(result.includes(card), true);
  strictEqual(result.includes(series), true);
  deepStrictEqual(await query(3), result.slice(0, 3));
});

test('all three result rows keep 48 distinct items when available', async () => {
  const engine = catalogs(() =>
    [movie, series, card].flatMap((base) =>
      Array.from({ length: 80 }, (_, i) => ({ ...base, id: base.id + i }))
    )
  );
  const result = await searchCatalogs(
    engine,
    'query',
    144,
    ['movie', 'series'],
    undefined,
    new Set(['movie', 'series', 'boxset'])
  );
  for (const base of [movie, series, card]) {
    const row = result.filter((item) => item.id.startsWith(base.id));
    deepStrictEqual(
      row.map((entry) => entry.id),
      Array.from({ length: 48 }, (_, i) => base.id + i)
    );
  }
});

const films = Array.from({ length: 100 }, (_, i) => ({
  ...movie,
  id: String(i + 1),
}));
const pages = catalogs((_id, extras) => {
  const skip = Number(new URLSearchParams(extras).get('skip'));
  return films.slice(skip, skip + 20);
});

function unplayed(key: string, startIndex: number, played: boolean) {
  return {
    cursorKey: key,
    startIndex,
    limit: startIndex ? 60 : 20,
    select: (items: MetaPreview[]) =>
      items.filter((entry) => !played || entry.id !== '1'),
  };
}

test('a refreshed watch filter replaces every old offset after watch and unwatch', async () => {
  for (const played of [false, true, false]) {
    const read = (start: number) =>
      collectionMembers(pages, scoped, unplayed('unseen', start, played));
    const first = await read(0);
    const rest = await read(20);
    const start = played ? 1 : 0;
    deepStrictEqual(
      [...first.items, ...rest.items],
      films.slice(start, start + 80)
    );
  }
});

test('a late response from an earlier walk cannot restore stale watch offsets', async () => {
  const running = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const key = 'concurrent';
  await collectionMembers(pages, scoped, unplayed(key, 0, false));
  const pending = collectionMembers(pages, scoped, {
    ...unplayed(key, 20, false),
    select: async (items) => {
      if (items.length) {
        running.resolve();
        await resume.promise;
      }
      return items;
    },
  });
  await running.promise;
  const fresh = await collectionMembers(pages, scoped, unplayed(key, 0, true));
  resume.resolve();
  await pending;
  const rest = await collectionMembers(pages, scoped, unplayed(key, 20, true));
  deepStrictEqual([...fresh.items, ...rest.items], films.slice(1, 81));
});

test('no-store catalogs retry immediately and a complete response is cached', async (t) => {
  const wrapper = new Wrapper({
    name: 'Search',
    manifestUrl: 'https://example.invalid/manifest.json',
    timeout: 5000,
    preset: { type: 'custom', options: {} },
  } as Addon);
  let calls = 0;
  t.mock.method(wrapper, 'makeRequest', async () => {
    calls++;
    return calls === 1
      ? Response.json(
          { metas: [movie] },
          { headers: { 'cache-control': 'private, No-Store' } }
        )
      : Response.json({ metas: [movie, card] });
  });
  const read = () => wrapper.getCatalog('movie', 'search', 'search=test');
  const cached = () =>
    Cache.getInstance('catalog').get(
      'https://example.invalid/catalog/movie/search/search=test.json'
    );
  deepStrictEqual(await read(), [movie]);
  strictEqual(await cached(), undefined);
  deepStrictEqual(await read(), [movie, card]);
  deepStrictEqual(await cached(), [movie, card]);
  deepStrictEqual(await read(), [movie, card]);
  strictEqual(calls, 2);
});

const ai: Catalog = { ...search, id: 'list.other', searchRole: 'ai' };
const suggestion = { id: 'new', name: 'Another Movie', type: 'movie' };
const types = new Set(['movie', 'series', 'boxset']);
const progress = (update = (_items: MetaPreview[]) => {}) => ({
  signal: new AbortController().signal,
  update,
});

test('one progressive search exposes the first addon, then boosts descriptive AI without replacing verified data', async () => {
  const calls: string[] = [];
  const early = Promise.withResolvers<MetaPreview[]>();
  const delayed = Promise.withResolvers<void>();
  const engine = catalogs(() => []);
  engine.getCatalogs = () => [search, ai];
  engine.getCatalog = async (_type, id) => {
    calls.push(id);
    if (id === ai.id) await delayed.promise;
    return {
      success: true,
      data:
        id === ai.id
          ? [suggestion, { ...movie, name: 'Generated' }]
          : [movie, card],
      errors: [],
    };
  };
  const result = searchCatalogs(
    engine,
    'movies like Alien',
    48,
    undefined,
    undefined,
    types,
    progress(early.resolve)
  );
  deepStrictEqual(await early.promise, [movie, card]);
  delayed.resolve();
  deepStrictEqual(await result, [suggestion, card, movie]);
  deepStrictEqual(calls, [search.id, ai.id]);
});

test('a fast AI answer never takes over ordinary title queries, even if its catalog comes first', async () => {
  const engine = catalogs((id) =>
    id === ai.id ? [suggestion] : [movie, series]
  );
  engine.getCatalogs = () => [ai, search];
  for (const term of [
    'Film',
    'Film 2024',
    'Gremlins movies',
    'Alien',
    'A Long Movie Title With Many Words',
  ]) {
    const partials: MetaPreview[][] = [];
    const result = await searchCatalogs(
      engine,
      term,
      48,
      undefined,
      undefined,
      types,
      progress((items) => partials.push(items))
    );
    strictEqual(result[0], movie);
    strictEqual(result.at(-1), suggestion);
    strictEqual(
      partials.some((items) => items.includes(suggestion)),
      false
    );
  }
});

test('direct movie IDs and autocomplete avoid AI inference', async () => {
  const calls: string[] = [];
  const engine = catalogs((id) => {
    calls.push(id);
    return [movie];
  });
  engine.getCatalogs = () => [ai, search];
  for (const term of [
    'tt0123456',
    'tmdb:123',
    'TMDB:movie:123',
    'imdb:tt0123456',
  ])
    await searchCatalogs(
      engine,
      term,
      48,
      undefined,
      undefined,
      types,
      progress()
    );
  await searchCatalogs(
    engine,
    'inter',
    5,
    undefined,
    undefined,
    types,
    'hints'
  );
  deepStrictEqual(calls, Array(5).fill(search.id));
});

test('an exact film named like a description and a provider failure keep ordinary movie ranks', async () => {
  const exact = { ...movie, name: 'Films About Ghosts' };
  const warning = { ...suggestion, id: 'aiom.error.test' };
  for (const [term, extra] of [
    ['Films about ghosts', suggestion],
    ['movies like Alien', warning],
  ] as const) {
    const engine = catalogs((id) => (id === ai.id ? [extra] : [exact]));
    engine.getCatalogs = () => [ai, search];
    const result = await searchCatalogs(
      engine,
      term,
      48,
      undefined,
      undefined,
      types,
      progress()
    );
    deepStrictEqual(result, [exact, extra]);
  }
});

test('only enabled catalogs stream, incomplete reads are kept in the current request and aborted queries stop publishing', async () => {
  const engine = catalogs(() => []);
  engine.getCatalogs = () => [{ ...search, progressiveSearch: true }];
  const shown: MetaPreview[][] = [];
  const controller = new AbortController();
  engine.getCatalog = async (_type, _id, _extra, preview) => {
    await preview!([movie, series, card]);
    controller.abort();
    await preview!([suggestion]);
    throw new Error('incomplete');
  };
  const items = await searchCatalogs(
    engine,
    'test',
    48,
    undefined,
    undefined,
    new Set(['movie', 'boxset']),
    {
      signal: controller.signal,
      update: (items) => shown.push(items),
    }
  );
  deepStrictEqual(shown, [[movie, card]]);
  deepStrictEqual(items, [movie, card]);
});

test('opt-in addon stream decodes split UTF-8 once and caches the final page alone', async (t) => {
  const wrapper = new Wrapper({
    name: 'Search',
    manifestUrl: 'https://example.invalid/manifest.json',
    timeout: 5000,
    preset: { type: 'custom', options: {} },
    headers: { 'X-Addon': 'preserved' },
  } as Addon);
  const title = { ...movie, name: 'Noël' };
  let calls = 0;
  t.mock.method(
    wrapper,
    'makeRequest',
    async (_url: string, options: { headers: Record<string, string> }) => {
      calls++;
      strictEqual(options.headers['X-Addon'], 'preserved');
      strictEqual(
        options.headers.Accept,
        'application/x-ndjson, application/json'
      );
      const bytes = Buffer.from(
        JSON.stringify({ metas: [title], done: false }) +
          '\n' +
          JSON.stringify({ metas: [title, card], done: true }) +
          '\n'
      );
      return new Response(
        new ReadableStream({
          start(c) {
            for (const b of bytes) c.enqueue(Uint8Array.of(b));
            c.close();
          },
        }),
        { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } }
      );
    }
  );
  const snapshots: MetaPreview[][] = [];
  const data = await wrapper.getCatalog(
    'movie',
    'progressive',
    'search=film',
    async (items) => {
      snapshots.push(items);
    }
  );
  deepStrictEqual(data, [title, card]);
  deepStrictEqual(snapshots, [[title]]);
  deepStrictEqual(
    await wrapper.getCatalog('movie', 'progressive', 'search=film'),
    [title, card]
  );
  strictEqual(calls, 1);
});

test('interrupted or invalid catalog streams never produce a cacheable final page', async () => {
  const { readCatalogStream } = await import('../main/catalog-stream.js');
  const first = JSON.stringify({ metas: [movie], done: false }) + '\n';
  const last = JSON.stringify({ metas: [movie, card], done: true }) + '\n';
  for (const body of [
    first,
    first + first + last,
    last + first,
    first + '{}\n',
    last.slice(0, -2),
  ]) {
    await rejects(
      readCatalogStream(
        new Response(body),
        (data) => data,
        async () => {}
      )
    );
  }
});

test('description detection stays conservative across languages and short title queries', async () => {
  const { descriptiveSearch } = await import('./search-order.js');
  for (const query of [
    'films comme Amélie',
    'películas sobre viajes en el tiempo',
    'movies where people get stuck in a time loop',
    'something funny to watch with my family tonight',
    'Filme wie Alien',
    'фильмы про любовь',
  ])
    strictEqual(descriptiveSearch(query), true, query);
  for (const query of [
    'Knowing',
    'About Time',
    'Find Me Guilty',
    'Something Like It',
    'Gremlins movies',
    'Christmas movies',
    'Movie 43',
    'Comédie',
    'Frances',
  ])
    strictEqual(descriptiveSearch(query), false, query);
});
