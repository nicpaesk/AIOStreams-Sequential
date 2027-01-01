import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../index.js';
import { JellyfinRepository } from '../db/repositories/jellyfin.js';
import { Cache } from '../utils/cache.js';
import { decodeItemId, encodeItemId, flushPendingIds } from './ids.js';
import type { JellyfinDescriptor } from './types.js';

test('a newly listed custom movie ID resolves before and during the buffered database write', async (t) => {
  const cache = Cache.getInstance<string, JellyfinDescriptor>('jellyfin-ids');
  t.mock.method(cache, 'get', async () => undefined);
  t.mock.method(cache, 'set', async () => {});
  const lookup = t.mock.method(
    JellyfinRepository,
    'lookupId',
    async () => null
  );
  const flush = Promise.withResolvers<void>();
  t.mock.method(JellyfinRepository, 'rememberIds', () => flush.promise);
  const descriptor = { k: 'movie', t: 'movie', i: 'custom:instant' } as const;
  const id = encodeItemId(descriptor);
  const expected = { kind: 'descriptor', descriptor };
  assert.deepEqual(await decodeItemId(id), expected);
  const write = flushPendingIds();
  assert.deepEqual(await decodeItemId(id), expected);
  assert.equal(lookup.mock.callCount(), 0);
  flush.resolve();
  await write;
  // Once committed, normal reads use the durable mapping again.
  assert.equal(await decodeItemId(id), null);
  assert.equal(lookup.mock.callCount(), 1);
});
