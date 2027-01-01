import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import subtitles from '../src/routes/jellyfin/subtitles.js';

const { log, context, pick } = vi.hoisted(() => ({
  log: vi.fn(),
  pick: vi.fn(() => ({ msid: 'movie' })),
  context: { play: '', profile: 'viewer' },
}));
vi.mock('@aiostreams/core', () => ({
  createLogger: () => ({ debug: log }),
  externalSubtitleFor: () => ({
    url: 'https://test.invalid/movie.srt?secret=private',
  }),
  subtitleExtensionOf: () => 'srt',
  convertSubtitle: (body: string, _from: string, to: string) => ({
    contentType: 'text/plain',
    body: to + ' ' + body,
  }),
  readBodyCapped: async (reply: Response, limit: number) => {
    const body = Buffer.from(await reply.arrayBuffer());
    if (body.length > limit) throw new Error('over limit');
    return body;
  },
}));
vi.mock('../src/routes/jellyfin/context.js', () => ({
  param: (req: express.Request, key: string) => req.params[key],
  jfOptional: (handler: express.RequestHandler) => handler,
}));
vi.mock('../src/routes/jellyfin/playback.js', () => ({
  locate: async () => ({
    ctx: { profile: { id: context.profile }, scope: () => 'scope' },
  }),
  ensureMemo: async () => ({ psid: context.play }),
  pickSource: pick,
}));
const direct = globalThis.fetch;
const upstream = vi.fn<typeof fetch>();
const app = express();
app.use(subtitles);
let server: ReturnType<typeof app.listen>;
const request = (extension = 'srt') =>
  direct(
    'http://127.0.0.1:' +
      (server.address() as AddressInfo).port +
      '/Videos/item/movie/Subtitles/1/Stream.' +
      extension
  );

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
beforeEach(({ task }) => {
  context.play = task.id;
  context.profile = 'viewer';
  upstream.mockReset();
  log.mockReset();
  pick.mockClear();
  vi.stubGlobal('fetch', upstream);
});
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

it('caches the full original across formats and scopes it to one profile and play', async () => {
  const raw = 'subtitle'.repeat(100_000);
  upstream.mockImplementation(async () => new Response(raw));
  const first = await request();
  expect(first.headers.get('cache-control')).toBe('private, no-store');
  expect(await first.text()).toBe('srt ' + raw);
  expect(await (await request('vtt')).text()).toBe('vtt ' + raw);
  expect(upstream).toHaveBeenCalledTimes(1);
  context.profile = 'other';
  await (await request()).text();
  context.play = 'other play';
  await (await request()).text();
  expect(upstream).toHaveBeenCalledTimes(3);
});

it.each(['private', 'no-store', 'no-cache', 'max-age=0'])(
  'respects %s without caching the original',
  async (policy) => {
    upstream.mockImplementation(
      async () => new Response('text', { headers: { 'Cache-Control': policy } })
    );
    await (await request()).text();
    await (await request()).text();
    expect(upstream).toHaveBeenCalledTimes(2);
  }
);

it('shares an in-flight download between concurrent format requests', async () => {
  const load = Promise.withResolvers<Response>();
  upstream.mockImplementation(() => load.promise);
  const first = request();
  const second = request('json');
  await vi.waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
  load.resolve(
    new Response('text', { headers: { 'Cache-Control': 'no-store' } })
  );
  expect(await (await first).text()).toBe('srt text');
  expect(await (await second).text()).toBe('json text');
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('refuses partial and oversized files, redacts failed remote URLs, and retries later', async () => {
  upstream
    .mockResolvedValueOnce(new Response('partial', { status: 206 }))
    .mockResolvedValueOnce(new Response('a'.repeat(5 * 1024 * 1024 + 1)))
    .mockRejectedValueOnce(new Error('secret=private'))
    .mockResolvedValueOnce(new Response('valid'));
  for (let n = 0; n < 3; n++) {
    const failed = await request();
    expect(failed.status).toBe(502);
    expect(failed.headers.get('cache-control')).toBe('private, no-store');
  }
  expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  expect(await (await request()).text()).toBe('srt valid');
});

it('evicts old originals after the combined byte limit is hit', async () => {
  const raw = 'a'.repeat(4 * 1024 * 1024 + 64);
  upstream.mockImplementation(async () => new Response(raw));
  for (const profile of ['A', 'B', 'C', 'D', 'D', 'A']) {
    context.profile = profile;
    await (await request()).arrayBuffer();
  }
  expect(upstream).toHaveBeenCalledTimes(5);
});
