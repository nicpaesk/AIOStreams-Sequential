import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renewableRanges } from './playback-ranges.js';

const size = 16 * 1024 * 1024;
const now = new AbortController().signal;
const tag = '"movie-v1"';
const denied = () => new Response(null, { status: 403 });
function rangeResponse(
  range: string,
  etag: string | null = tag,
  change = 0,
  bytes = size
) {
  const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
  const start = Number(a),
    end = Number(b);
  return new Response(new Uint8Array(end - start + 1).fill(change + 1), {
    status: 206,
    headers: {
      'Content-Range': `bytes ${start}-${end}/${bytes}`,
      ...(etag && { ETag: etag }),
    },
  });
}
const defaults = {
  url: 'old',
  size,
  etag: tag,
  signal: now,
  account: () => {},
  renew: async () => 'renewed',
};

test('concurrent seeks renew once and retry exact ranges, then use the new URL', async () => {
  const requests: string[] = [];
  let renewals = 0;
  const get = renewableRanges({
    ...defaults,
    renew: async () => {
      renewals++;
      return 'renewed';
    },
    read: async (url, range) => {
      requests.push(url + ' ' + range);
      return url === 'old' ? denied() : rangeResponse(range);
    },
  });
  const a = await Promise.all([get(100, 120, now), get(300, 330, now)]);
  assert.equal((await a[0].arrayBuffer()).byteLength, 20);
  assert.equal((await a[1].arrayBuffer()).byteLength, 30);
  await get(8000, 9000, now);
  assert.equal(renewals, 1);
  assert.deepEqual(requests, [
    'old bytes=100-119',
    'old bytes=300-329',
    'renewed bytes=0-0',
    'renewed bytes=100-119',
    'renewed bytes=300-329',
    'renewed bytes=8000-8999',
  ]);
});

test('rejects unknown, changed or misaligned files before handing a reader any data', async () => {
  for (const bad of [
    () => rangeResponse('bytes=0-0', '"other"'),
    () => rangeResponse('bytes=0-0', null),
    () => rangeResponse('bytes=0-0', tag, 0, size + 1),
    () => rangeResponse('bytes=1-1'),
    () => new Response('not a range'),
  ]) {
    let count = 0;
    const get = renewableRanges({
      ...defaults,
      renew: async () => {
        count++;
        return 'renewed';
      },
      read: async (url) => (url === 'old' ? denied() : bad()),
    });
    await assert.rejects(get(10, 20, now));
    await assert.rejects(get(12, 21, now));
    assert.equal(count, 1);
  }
});

test('weak validators require matching bounded samples at beginning, middle and end', async () => {
  for (const changed of [true, false]) {
    let counted = 0;
    const get = renewableRanges({
      ...defaults,
      etag: 'W/"movie-v1"',
      account: (n) => (counted += n),
      read: async (url, range) => {
        if (range === 'bytes=10-19' && url === 'old') return denied();
        const different =
          url === 'renewed' &&
          changed &&
          range.startsWith('bytes=' + size / 2 + '-');
        return rangeResponse(range, null, different ? 1 : 0);
      },
    });
    if (changed) await assert.rejects(get(10, 20, now));
    else
      assert.equal(
        (await (await get(10, 20, now)).arrayBuffer()).byteLength,
        10
      );
    assert.equal(counted, 6 * 16 * 1024);
  }
});

test('ordinary buffering errors and unchanged rejected URLs never spin retries', async () => {
  let calls = 0;
  let refreshes = 0;
  const get = renewableRanges({
    ...defaults,
    read: async () => {
      calls++;
      return calls === 1 ? new Response(null, { status: 503 }) : denied();
    },
    renew: async () => {
      refreshes++;
      return 'old';
    },
  });
  await assert.rejects(get(500, 530, now));
  assert.equal(refreshes, 0);
  await assert.rejects(get(820, 920, now));
  assert.equal(refreshes, 1);
  assert.equal(calls, 2);
});

test('aborting an obsolete seek leaves other readers on the same renewal', async () => {
  const pending = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const waiter = new AbortController();
  const get = renewableRanges({
    ...defaults,
    read: async (url, range) =>
      url === 'old' ? denied() : rangeResponse(range),
    renew: async () => {
      started.resolve();
      return pending.promise;
    },
  });
  const first = get(10, 30, waiter.signal);
  const second = get(40, 70, now);
  await started.promise;
  waiter.abort();
  await assert.rejects(first, { name: 'AbortError' });
  pending.resolve('new');
  assert.equal((await (await second).arrayBuffer()).byteLength, 30);
});

test('weak-validator sampling does not delay playback and unknown identity prevents retries', async () => {
  const sample = Promise.withResolvers<Response>();
  let renewals = 0;
  const get = renewableRanges({
    ...defaults,
    etag: null,
    read: async (_, range) =>
      range === 'bytes=0-16383'
        ? sample.promise
        : range === 'bytes=200-209'
          ? denied()
          : rangeResponse(range, null),
    renew: async () => {
      renewals++;
      return 'other';
    },
  });
  const initial = await get(10, 20, now);
  assert.equal((await initial.arrayBuffer()).byteLength, 10);
  sample.resolve(new Response('whole body ignored'));
  await assert.rejects(get(200, 210, now));
  assert.equal(renewals, 0);
});
