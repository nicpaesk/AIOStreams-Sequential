import { deepStrictEqual, strictEqual } from 'node:assert';
import { before, mock, test } from 'node:test';
import '../index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import type { MetaPreview } from '../db/schemas.js';
import type { AIOStreams } from '../main/index.js';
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
  deepStrictEqual(result, [card, movie, series]);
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
  deepStrictEqual(built, ['BoxSet', 'Movie', 'Series']);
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

test('a source with a required genre stays off Home and is never probed unfiltered', async () => {
  const calls: (string | undefined)[] = [];
  const engine = catalogs((_id, extras) => {
    calls.push(extras);
    if (extras === 'genre=rare') return [movie];
    if (extras === 'genre=rare&skip=1') return [{ ...movie, id: 'unseen' }];
    return [];
  });
  const meta = {
    collection: {
      sources: [{ type: 'movie', catalogId: source.id, genre: 'rare' }],
    },
  };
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
