import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const root = resolve(import.meta.dirname, '../../..');
const movie = {
  id: 'seq:normal',
  type: 'movie',
  name: 'Sequential Test',
  releaseInfo: '2026',
};
const show = {
  ...movie,
  type: 'series',
  videos: [
    {
      id: movie.id + ':1:1',
      title: 'Pilot',
      season: 1,
      episode: 1,
      released: '2025-01-01T00:00:00.000Z',
    },
  ],
};
const groups = [
  ['prime', 'true'],
  ['other', 'true'],
  ['extra', 'count(totalStreams) == 0'],
  ['last', 'true'],
];

function manifest(id, type) {
  const other = type === 'series' ? 'movie' : 'series';
  const withCatalog = id === 'prime';
  return {
    id: 'local.' + id,
    name: id,
    version: '1.0.0',
    types: [id === 'other' ? other : type],
    resources: withCatalog ? ['catalog', 'meta', 'stream'] : ['stream'],
    catalogs: withCatalog
      ? [
          {
            type,
            id: 'tests',
            name: 'Tests',
            extra: [{ name: 'search', isRequired: true }],
          },
        ]
      : [],
  };
}

function stream(addon, resolution, episode) {
  const filename =
    'Sequential.Test.' +
    (episode ? 'S01E01' : '2026') +
    '.' +
    resolution +
    '.WEB-DL.mkv';
  return {
    name: addon,
    title: filename,
    url: addonURL + '/' + addon + '/' + filename,
    behaviorHints: { filename },
  };
}

export const calls = [];
const fixtures = createServer(async (req, res) => {
  const [, scenario, addon, resource, type, id] = decodeURIComponent(
    new URL(req.url, addonURL).pathname
  ).split('/');
  const episode = scenario === 'episode';
  const meta = episode ? show : movie;
  const send = (data) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (scenario === 'api') return send({ page: 1, totalPages: 1, items: [] }); // SeaDex startup
  if (resource === 'manifest.json') return send(manifest(addon, meta.type));
  if (resource === 'catalog') return send({ metas: [meta] });
  if (resource === 'meta') return send({ meta });
  if (resource === 'stream') {
    const expected = episode ? show.videos[0].id : movie.id;
    calls.push(
      type === meta.type && id === expected + '.json'
        ? addon
        : 'unexpected stream target'
    );
    const gate = barriers.get(addon);
    if (gate) {
      gate.started.resolve();
      gate.response = res;
      await gate.promise;
    }
    if (scenario === 'prefetch-empty' && addon === 'prime')
      return send({ streams: [] });
    if (scenario === 'prefetch-error' && addon === 'extra') {
      res.writeHead(400).end('The addon could not serve this title');
      return;
    }
    if (scenario === 'empty' && addon !== 'last') return send({ streams: [] });
    if (addon === 'extra')
      return send({
        streams: ['1080p', '2160p', '480p'].map((r) =>
          stream(addon, r, episode)
        ),
      });
    return send({
      streams: [stream(addon, addon === 'prime' ? '1080p' : '720p', episode)],
    });
  }
  res.writeHead(404).end();
});
const barriers = new Map();
// Resolve only after the actual HTTP request hits this addon. Keeping a
// response open lets a test prove overlap without measuring elapsed times.
export function holdAddon(addon) {
  const gate = { ...Promise.withResolvers(), started: Promise.withResolvers() };
  barriers.set(addon, gate);
  return {
    started: gate.started.promise,
    isHeld: () => gate.response?.writable && !gate.response.destroyed,
    release() {
      barriers.delete(addon);
      gate.resolve();
    },
  };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function availablePort() {
  const probe = createServer();
  const url = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return new URL(url).port;
}

let directory, addonURL, origin, browser;
const children = [];
function launch(exe, args, env = {}) {
  const child = spawn(exe, args, {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, ...env },
  });
  children.push(child);
  return child;
}

async function startRedis() {
  if (!process.env.REDIS_SERVER) return {};
  const port = await availablePort();
  const redis = launch(process.env.REDIS_SERVER, [
    '--port',
    port,
    '--bind',
    '127.0.0.1',
    '--save',
    '',
    '--appendonly',
    'no',
  ]);
  let ready = false;
  redis.stdout.on('data', (data) => {
    if (data.toString().includes('Ready to accept connections')) ready = true;
  });
  for (let i = 0; i < 100 && !ready; i++) {
    assert.equal(redis.exitCode, null, 'Redis failed');
    await sleep(100);
  }
  assert.ok(ready, 'Redis readiness timeout');
  return { REDIS_URI: 'redis://127.0.0.1:' + port };
}

export async function start() {
  directory = await mkdtemp(join(tmpdir(), 'aiostreams-sequential-'));
  addonURL = await listen(fixtures);
  const redis = await startRedis();
  const port = await availablePort();
  origin = 'http://127.0.0.1:' + port;
  const child = launch(
    process.execPath,
    [join(root, 'packages/server/dist/server.js')],
    {
      ...redis,
      NODE_ENV: 'production',
      BASE_URL: origin,
      PORT: port,
      DATABASE_URI: 'sqlite://' + join(directory, 'db.sqlite'),
      SECRET_KEY: randomBytes(32).toString('hex'),
      ANALYTICS_ENABLED: 'false',
      ANIME_DB_LEVEL_OF_DETAIL: 'none',
      COMMUNITY_URL: '',
      REMUXDB_ENABLED: 'false',
      REMUXDB_CONTRIBUTE: 'false',
      REMUXDB_BASE_URL: addonURL,
      COMMUNITY_TRUST: 'false',
      BUILTIN_SEADEX_URL: addonURL,
      ID_MAPPINGS_ENABLED: 'false',
      SCENE_MAPPINGS_ENABLED: 'false',
      DISABLE_RATE_LIMITS: 'true',
      ALLOW_PRIVATE_URLS: 'true',
      JELLYFIN_ENABLED: 'true',
      JELLYFIN_DISCOVERY: 'false',
      PIPELINE_CACHE_TTL: '120',
    }
  );
  child.stdout.resume();
  let healthy = false;
  for (let i = 0; i < 200; i++) {
    assert.equal(
      child.exitCode,
      null,
      'Server stopped during startup. Check the build.'
    );
    try {
      const r = await fetch(origin + '/api/v1/health', {
        signal: AbortSignal.timeout(1500),
      });
      if (r.ok) {
        healthy = true;
        break;
      }
    } catch {}
    await sleep(200);
  }
  assert.ok(healthy, 'Media server readiness timeout');
  assert.ok((await fetch(origin + '/jellyfin/web/')).ok, 'Missing web app');
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  });
  console.log(
    'Ready: local web + server, SQLite, ' +
      (redis.REDIS_URI ? 'Redis' : 'memory') +
      ', Chromium ' +
      browser.version()
  );
}

export async function stop() {
  for (const gate of barriers.values()) gate.resolve();
  await browser?.close();
  fixtures.closeAllConnections();
  fixtures.close();
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode) continue;
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await done;
    clearTimeout(timer);
  }
  if (directory) await rm(directory, { force: true, recursive: true });
}

function conditionFor(scenario, id, condition) {
  if (scenario === 'automatic' || scenario === 'prefetch') return 'true';
  if (scenario === 'empty' && id === 'extra') return 'false';
  if (scenario === 'episode' && id === 'last') return 'queryType == "movie"';
  return condition;
}

export async function createUser(scenario = 'normal', existing) {
  const prefetch = scenario.startsWith('prefetch');
  // The empty primary must still be the first *eligible* group, even if a
  // series-only group precedes it in the saved movie search strategy.
  const order =
    scenario === 'prefetch-empty'
      ? [groups[1], groups[0], ...groups.slice(2)]
      : groups;
  const password = existing?.password ?? randomBytes(16).toString('hex');
  const r = await fetch(origin + '/api/v1/user', {
    method: existing ? 'PUT' : 'POST',
    headers: {
      'content-type': 'application/json',
      ...(existing && {
        authorization:
          'Basic ' +
          Buffer.from(existing.uuid + ':' + password).toString('base64'),
      }),
    },
    body: JSON.stringify({
      ...(!existing && { password }),
      config: {
        sortCriteria: { global: [{ key: 'resolution', direction: 'desc' }] },
        formatter: { id: 'gdrive' },
        ...(['limited', 'prefetch-empty'].includes(scenario) && {
          resultLimits: { global: 1 },
        }),
        ...(scenario === 'episode' && {
          excludedStreamExpressions: [
            { enabled: true, expression: "resolution(streams, '1080p')" },
          ],
        }),
        preferredResolutions: ['2160p', '1080p', '720p'],
        excludedResolutions: ['480p'],
        deduplicator: {
          enabled: true,
          http: 'single_result',
          keys: ['filename'],
        },
        presets: groups.map(([id]) => ({
          type: 'custom',
          instanceId: id,
          enabled: true,
          options: {
            name: id,
            manifestUrl:
              addonURL + '/' + scenario + '/' + id + '/manifest.json',
            timeout: prefetch ? 30000 : 10000,
          },
        })),
        ...(scenario === 'dynamic' && {
          dynamicAddonFetching: { enabled: true, condition: 'false' },
        }),
        groups: {
          enabled: !['default', 'dynamic'].includes(scenario),
          ...(prefetch && { prefetch: true }),
          behaviour: scenario === 'parallel' ? 'parallel' : 'sequential',
          groupings: order.map(([id, condition]) => ({
            addons: [id],
            condition: conditionFor(scenario, id, condition),
          })),
        },
        profiles: [
          { id: '', name: 'Owner' },
          { id: 'guest', name: 'Guest', history: 'own' },
        ],
      },
    }),
  });
  assert.ok(r.ok, 'Profile save HTTP ' + r.status);
  return { uuid: (await r.json()).data.uuid, password };
}

// A fresh Jellyfin login with no web session or warmed PlaybackInfo memo.
export async function stockListing({ uuid, password }) {
  const headers = { 'content-type': 'application/json' };
  const request = async (path, body) => {
    const response = await fetch(origin + '/jellyfin' + path, {
      headers,
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.ok(
      response.ok,
      'Stock-style ' +
        path.split('?')[0].split('/').at(-1) +
        ' failed, HTTP ' +
        response.status
    );
    return response.json();
  };
  const auth = await request('/Users/AuthenticateByName', {
    Username: uuid + '/Owner',
    Pw: password,
  });
  headers['X-Emby-Token'] = auth.AccessToken;
  const query = new URLSearchParams({
    SearchTerm: movie.name,
    IncludeItemTypes: 'Movie',
    Recursive: 'true',
  });
  const { Items } = await request('/Items?' + query);
  assert.equal(Items[0].Name, movie.name);
  // Use the newly issued custom item ID immediately. This must work even
  // before the server's deferred database flush, including with Redis.
  return request('/Items/' + Items[0].Id + '/PlaybackInfo', {
    UserId: auth.User.Id,
  });
}

export const playback = (page) =>
  page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith('/PlaybackInfo')
  );
export async function openPicker(user, profile = 'Owner') {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 950 },
    reducedMotion: 'reduce',
    locale: 'en-GB',
  });
  page.setDefaultTimeout(30000);
  const app = await page.goto(origin + '/jellyfin/web/#/search');
  assert.ok(app.ok(), 'Could not load built web app');
  await page
    .locator('input[autocomplete=username]')
    .fill(user.uuid + '/' + profile);
  const password = page.locator('input[type=password]');
  await password.fill(user.password);
  const [auth] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/Users/AuthenticateByName')),
    password.press('Enter'),
  ]);
  assert.ok(auth.ok(), 'Sign-in failed');
  const { AccessToken } = await auth.json();
  const picker = page
    .locator('[data-ui=user-picker]')
    .getByText(profile, { exact: true });
  const input = page.locator('input[type=search]:visible');
  const link = page.locator('a[href="#/search"]:visible').first();
  await picker.or(input).or(link).first().waitFor();
  if (await picker.isVisible()) await picker.click();
  await input.or(link).first().waitFor();
  if (!(await input.isVisible())) await link.click();
  await input.fill(movie.name);
  await input.press('Enter');
  await page.locator('[data-ui=poster-card]:visible').first().click();
  const [info] = await Promise.all([
    playback(page),
    page.locator('[data-ui=item-action][data-name=play]').click(),
  ]);
  assert.ok(info.ok());
  await page.locator('[data-name=search-again]').waitFor();
  const post = async (body, status = 200, authenticated = true) => {
    const r = await fetch(info.url(), {
      method: 'POST',
      headers: {
        ...(authenticated && { 'X-Emby-Token': AccessToken }),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, status);
    if (r.ok) return r.json();
  };
  assert.equal(info.request().postDataJSON().AllVersions, true);
  return {
    page,
    post,
    body: await info.json(),
    next: page.locator('[data-name=search-next-group]'),
  };
}
