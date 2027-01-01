import { deepStrictEqual, strictEqual } from 'node:assert';
import { test } from 'node:test';
import type { MetaPreview } from '../db/schemas.js';
import { classifySearchIntent } from './search-intent.js';
import { orderedSearch } from './search-order.js';

const movie = (name: string, extra = {}): MetaPreview => ({
  type: 'movie',
  name,
  id: name,
  ...extra,
});
const hint = (searchIntent: unknown) => [movie('Arrival', { searchIntent })];
const wrong = [hint('descriptive')];

test('literal searches outrank even a contradictory AI response', () => {
  for (const term of [
    '「ホラー映画」',
    '“movies like Alien”',
    '« films sur la guerre »',
    '„Filme wie Alien“',
    '»Filme wie Alien«',
    '„filmy jak Titanic”',
    '‹films comme Amélie›',
    '〝movies like Alien〞',
    'فيلم مثل تيتانيك ١٩٩٧',
    'Movies like Dune (２０２１)',
    'Films sur Mars 2002',
    'tmdb:movie:123',
    'tt0421206',
    'The Lord of the Rings',
    'Show Me the Father',
    "Who's Afraid of Virginia Woolf?",
    'Someone to Watch Over Me',
    'Watch Out for the Automobile',
    'Looking for Comedy in the Muslim World',
    'I Want to Love You Till Your Dying Day Pilot Film',
    'Tamagotchi Movie 2: Happiest Story In The Universe!?',
    'バイト先は「悪の組織」!?',
    'Le film de ma vie',
    'In the Mood for Love',
    'В бой идут одни старики',
    'インターステラー',
    'movies like ' + 'it '.repeat(180),
    '',
  ])
    strictEqual(classifySearchIntent(term, [], wrong), 'ordinary', term);
});

test('title protection uses localized, alternate and near matches without rewriting the search', () => {
  const title = 'Un film comme les autres';
  for (const term of [
    title,
    'Un film comme les autres!',
    'Un film comme les auters',
    'Un film comme les autrez',
    'Un film comme les autre',
    'Un film comme les autrres',
  ]) {
    strictEqual(classifySearchIntent(term), 'descriptive', term);
    for (const data of [
      { name: title + ' (1968)' },
      { originalTitle: title },
      { original_title: title },
      { aliases: [title] },
      { aliases: [{ name: title }] },
      { translations: [title] },
      { original_name: title },
      { alternativeTitles: [{ title }] },
    ]) {
      const match = movie('A Film Like Any Other', data);
      strictEqual(
        classifySearchIntent(term, [[match]], wrong),
        'ordinary',
        term
      );
      strictEqual(
        classifySearchIntent(term, [], [[match], ...wrong]),
        'ordinary',
        term
      );
    }
  }
  strictEqual(
    classifySearchIntent('FILMS COMME AMÉLIE', [[movie('Films comme Amelie')]]),
    'ordinary'
  );
  strictEqual(
    classifySearchIntent('films comme Amélie', [[movie('Amélie')]]),
    'descriptive'
  );
  strictEqual(
    classifySearchIntent('films comme Amélie', [
      [movie('Films comme Amélie', { collection: {} })],
    ]),
    'descriptive'
  );
});

test('only AI catalogs supply model intent and they need independent request evidence', () => {
  const term = 'Ningependa kutazama filamu inayofanana na Interstellar';
  strictEqual(classifySearchIntent(term), 'ordinary');
  strictEqual(classifySearchIntent(term, wrong), 'ordinary');
  for (const value of ['descriptive', 'ambiguous', 'ordinary'] as const) {
    strictEqual(classifySearchIntent(term, [], [hint(value)]), value);
  }
  for (const value of [false, 0, 'sure', { descriptive: true }, null]) {
    strictEqual(classifySearchIntent(term, [], [hint(value)]), 'ordinary');
  }
  strictEqual(
    classifySearchIntent(term, [], [hint('descriptive'), hint('ambiguous')]),
    'ordinary'
  );
  strictEqual(
    classifySearchIntent('films comme Amélie', [], [hint('ordinary')]),
    'ordinary'
  );
  strictEqual(classifySearchIntent('films de Noël', [], wrong), 'ambiguous');
  strictEqual(
    classifySearchIntent('movies like Alien', [], [hint('ambiguous')]),
    'ambiguous'
  );
});

test('category mixes just one novel choice into each row, keeping both leading titles and original metadata', () => {
  const a = movie('A');
  const b = movie('B');
  const c = movie('C');
  const x = movie('X');
  const y = movie('Y');
  const card = movie('Horror movies', { collection: { sources: [] } });
  const series = (m: MetaPreview) => ({ ...m, type: 'series' as const });
  const originals = [a, series(a), card, a, series(b), b, c, series(c)];
  const ai = [[{ ...b, name: 'AI' }, x, series(x), x, y, series(y)]];
  const result = [
    ...orderedSearch('horror movies', [originals], ai, true, true),
  ];
  deepStrictEqual(result, [
    a,
    card,
    series(a),
    a,
    series(b),
    series(x),
    b,
    x,
    c,
    series(c),
    y,
    series(y),
  ]);
  deepStrictEqual(
    [...orderedSearch('horror movies', [[a]], [[x, y]], true, true)],
    [a, x, y]
  );
});

test('a late title beats an earlier plausible description on every snapshot', () => {
  const term = 'Film comme toi';
  const page = [movie('Other result')];
  const title = movie(term);
  const suggestion = movie('Arrival');
  strictEqual(classifySearchIntent(term), 'descriptive');
  deepStrictEqual([...orderedSearch(term, [[]], wrong, true, false)], []);
  deepStrictEqual(
    [...orderedSearch(term, [page, []], wrong, true, false)],
    page
  );
  deepStrictEqual(
    [...orderedSearch(term, [page, [title]], [[suggestion]], true, true)],
    [...page, title, suggestion]
  );
  deepStrictEqual(
    [...orderedSearch(term, [page], [[suggestion]], true, false, true)],
    [suggestion, ...page]
  );
});
