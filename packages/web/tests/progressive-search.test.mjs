import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readSearch,
  SEARCH_STREAM,
} from '../src/lib/jellyfin/search-stream.ts';
import { appendResults } from '../src/app/search/search-order.ts';

const row = (group, ...ids) => ({ group, items: ids.map((Id) => ({ Id })) });
const page = (Done, ...ids) => ({ Items: row('movies', ...ids).items, Done });
const stream = (body) =>
  new Response(body, {
    headers: { 'Content-Type': SEARCH_STREAM + '; charset=utf-8' },
  });

test('an older server can return a final JSON page to the same request', async () => {
  const full = { Items: [{ Id: 'ordinary' }] };
  assert.deepEqual(await readSearch(Response.json(full), assert.fail), full);
});

test('draws a complete snapshot before reading the rest, including split UTF-8', async () => {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const first = page(false, 'Noël');
  const second = page(false, 'Noël', 'Snowing');
  const final = page(true, 'Snowing', 'Noël');
  const updates = [];
  const answer = readSearch(stream(readable), (snapshot) =>
    updates.push(snapshot)
  );
  const encode = (text) => new TextEncoder().encode(text);
  const bytes = encode(JSON.stringify(first) + '\r\n');
  const split = bytes.indexOf(0xc3) + 1;
  await writer.write(bytes.slice(0, split));
  assert.deepEqual(updates, []);
  await writer.write(bytes.slice(split));
  assert.deepEqual(updates, [first]);
  await writer.write(
    encode('\n' + JSON.stringify(second) + '\n' + JSON.stringify(final))
  );
  await writer.close();
  assert.deepEqual(await answer, final);
  assert.deepEqual(updates, [first, second]);
});

test('empty intermediate snapshots do not flash an empty state and truncated pages cannot complete', async () => {
  const first = page(false, 'local');
  const seen = [];
  await assert.rejects(
    readSearch(
      stream(JSON.stringify(page(false)) + '\n' + JSON.stringify(first)),
      (snapshot) => seen.push(snapshot)
    ),
    /Incomplete/
  );
  assert.deepEqual(seen, [first]);
  await assert.rejects(
    readSearch(stream('{"Done":true}'), assert.fail),
    /Invalid/
  );
});

test('navigation keeps initial and later slots when AI replaces or reorders the top hits', () => {
  const initial = [row('movies', 'film', 'other'), row('collections', 'card')];
  const second = appendResults(
    initial,
    [
      row('people', 'person'),
      row('movies', 'ai', 'other', 'film', 'ai'),
      row('shows', 'series'),
      row('collections', 'new', 'card'),
    ],
    4
  );
  assert.deepEqual(second, [
    row('movies', 'film', 'other', 'ai'),
    row('collections', 'card', 'new'),
    row('people', 'person'),
    row('shows', 'series'),
  ]);
  assert.equal(appendResults(second, [row('movies', 'ai', 'film')], 4), second);
  const final = appendResults(
    second,
    [row('movies', 'latest', 'another', 'ai')],
    4
  );
  assert.deepEqual(final[0], row('movies', 'film', 'other', 'ai', 'latest'));
  assert.deepEqual(initial[0], row('movies', 'film', 'other'));
});

test('combined grid continues below a focused collection and retains its row limit', () => {
  const initial = [row('titles', 'show'), row('collections', 'card')];
  const appended = appendResults(initial, [row('titles', 'film', 'show')], 3);
  assert.deepEqual(appended, [...initial, row('titles', 'film')]);
  const final = appendResults(
    appended,
    [row('titles', 'show', 'other', 'film', 'late')],
    3
  );
  assert.deepEqual(final, [...initial, row('titles', 'film', 'other')]);
});

test('watch state refreshes without changing the selected card artwork or title', () => {
  const items = [{ Id: 'one', Name: 'First', PrimaryImageAspectRatio: 0.6 }];
  const UserData = { Played: true };
  const ranked = [
    { group: 'movies', items: [{ Id: 'one', Name: 'Later', UserData }] },
  ];
  const refreshed = appendResults(
    [{ group: 'movies', items, landscape: false }],
    ranked,
    3
  );
  assert.deepEqual(refreshed[0].items, [{ ...items[0], UserData }]);
  assert.equal(refreshed[0].landscape, false);
  assert.equal(appendResults(refreshed, ranked, 3), refreshed);
});

test('the final marker does not cancel a healthy stream before EOF', async () => {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const final = page(true, 'final');
  const answer = readSearch(stream(readable), assert.fail);
  await writer.write(new TextEncoder().encode(JSON.stringify(final) + '\n'));
  await writer.write(new TextEncoder().encode('\n'));
  await writer.close();
  assert.deepEqual(await answer, final);
});

test('rejects data after a final snapshot', async () => {
  const frames = [page(true, 'final'), page(false, 'late')]
    .map((frame) => JSON.stringify(frame))
    .join('\n');
  await assert.rejects(readSearch(stream(frames), assert.fail), /after final/);
});
