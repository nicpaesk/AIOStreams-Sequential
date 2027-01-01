// Run this file directly after building the app. See sequential.md.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  start,
  stop,
  calls,
  openPicker,
  createUser,
  holdExtra,
  playback,
} from './sequential-fixture.mjs';

const pass = (name) => console.log('PASS', name);
const step = (token) => ({ AllVersions: true, NextGroup: token });
const assertCalls = (...expected) => assert.deepEqual(calls, expected);

function groupState(body, next, states) {
  const groups = body.AIOStreamsGroups;
  assert.ok(groups, 'Missing sequential extension');
  assert.equal(groups.nextGroup, next);
  assert.equal(groups.remaining, next ? 5 - next : 0);
  assert.equal(!!groups.token, !!next);
  assert.deepEqual(
    groups.trace.map((g) => g.status),
    states
  );
  assert.ok(!('state' in groups) && !('scope' in groups));
  return groups.token;
}

async function visible({ page }, ...names) {
  const rows = page.locator('[data-ui=version]:visible');
  if (names.length) await rows.nth(names.length - 1).waitFor();
  else
    await page.getByText('No versions were found.', { exact: true }).waitFor();
  await rows.nth(names.length).waitFor({ state: 'hidden' });
  assert.deepEqual(
    (await rows.allInnerTexts()).map((s) => s.split('\n')[0]),
    names
  );
}

async function action({ page, next }, token, status = 200) {
  const button = token ? next : page.locator('[data-name=search-again]');
  const [r] = await Promise.all([playback(page), button.click()]);
  assert.equal(r.status(), status);
  const request = r.request().postDataJSON();
  assert.equal(request.AllVersions, true);
  assert.ok(request.NextGroup === token, 'Wrong continuation');
  assert.equal(!!request.Refresh, !token);
  if (r.ok()) {
    assert.match(r.headers()['cache-control'] ?? '', /no-store/);
    return r.json();
  }
}

async function manual() {
  const user = await createUser();
  const owner = await openPicker(user);
  const { page, post, body, next } = owner;
  const initial = ['automatic', 'ineligible', 'stopped', 'pending'];
  const first = groupState(body, 3, initial);
  await visible(owner, 'prime 1080p');
  await next.waitFor();
  assert.equal(await next.getAttribute('aria-label'), 'Search next group');
  const details = page.locator('[data-name=group-details]');
  await details.click();
  const trace = page.locator('[data-ui=versions-groups] li:visible');
  await trace.nth(3).waitFor();
  assert.match(await trace.nth(1).innerText(), /No applicable addons/);
  assert.match(await trace.nth(2).innerText(), /Condition not met/);
  await details.click();
  assertCalls('prime');
  pass(
    'automatic stop, skipped series-only addon, picker trace and next group 3'
  );

  const stock = await post({});
  assert.equal(stock.AIOStreamsGroups, undefined);
  assert.equal(stock.MediaSources.length, 1);
  await post(step(first), 401, false);
  await post({ NextGroup: first }, 400);
  await post(step('invalid'), 400);
  for (const incompatible of [
    { Refresh: true },
    { IsPlayback: true },
    { MediaSourceId: body.MediaSources[0].Id },
  ]) {
    await post({ ...step(first), ...incompatible }, 400);
  }
  assertCalls('prime');
  pass(
    'stock-style listing, unauthenticated and malformed continuation requests'
  );

  const hold = holdExtra();
  const advanced = action(owner, first);
  let duplicate;
  try {
    await Promise.race([
      hold.started,
      advanced.then(() => assert.fail('Second group did not reach fixture')),
    ]);
    await visible(owner, 'prime 1080p');
    assert.equal(await next.getAttribute('aria-busy'), 'true');
    assert.ok(await next.isDisabled());
    await next.press('Enter');
    duplicate = post(step(first));
    // Give the duplicate an opportunity to arrive while the fixture is held.
    await Promise.race([sleep(100), duplicate]);
    assertCalls('prime', 'extra');
  } finally {
    hold.release();
  }
  const [after, concurrent] = await Promise.all([advanced, duplicate]);
  const second = groupState(after, 4, [
    'automatic',
    'ineligible',
    'manual',
    'pending',
  ]);
  assert.ok(second !== first);
  assert.ok(concurrent.AIOStreamsGroups.token === second);
  assert.ok((await post(step(first))).AIOStreamsGroups.token === second);
  await visible(owner, 'extra 2160p', 'prime 1080p');
  assertCalls('prime', 'extra');
  pass(
    'prior results stay visible, one request on repeated presses, concurrent duplicate and retry, deduplication, filtering and sorting'
  );

  // The app addresses a source by its own id, even when the first row's
  // public Jellyfin id is an alias for the item itself.
  const sourceId = body.MediaSources[0].aiostreams.id;
  assert.ok(sourceId);
  const named = await post({
    MediaSourceId: sourceId,
    AllVersions: true,
    IsPlayback: true,
    SkipSubtitles: true,
  });
  assert.equal(named.AIOStreamsGroups, undefined);
  assert.equal(named.MediaSources.length, 1);
  assert.ok(named.MediaSources[0].Id === sourceId);
  assert.match(named.MediaSources[0].Name, /^prime 1080p/);
  assertCalls('prime', 'extra');
  pass(
    'named PlaybackInfo still resolves the original source without new calls'
  );

  const last = await action(owner, second);
  groupState(last, undefined, ['automatic', 'ineligible', 'manual', 'manual']);
  await next.waitFor({ state: 'hidden' });
  await visible(owner, 'extra 2160p', 'prime 1080p', 'last 720p');
  assert.equal((await post(step(second))).AIOStreamsGroups.remaining, 0);
  await post(step(first), 409);
  assertCalls('prime', 'extra', 'last');
  pass(
    'one group per click, final list, exhausted control hidden, stale step rejected'
  );

  const reset = await action(owner);
  const renewed = groupState(reset, 3, initial);
  assert.ok(renewed !== first);
  await next.waitFor();
  await visible(owner, 'prime 1080p');
  assertCalls('prime', 'extra', 'last', 'prime');
  await post(step(second), 409);
  pass('Search again starts at the primary group despite full pipeline cache');

  calls.length = 0;
  const guest = await openPicker(user, 'Guest');
  const guestToken = groupState(guest.body, 3, initial);
  assert.ok(guestToken !== renewed);
  await guest.post(step(renewed), 409);
  await post(step(guestToken), 409);
  await action(guest, guestToken);
  await visible(guest, 'extra 2160p', 'prime 1080p');
  assert.ok(
    (await post({ AllVersions: true })).AIOStreamsGroups.token === renewed
  );
  await visible(owner, 'prime 1080p');
  assertCalls('prime', 'extra');
  await guest.page.close();
  pass('same account and item, separate guest/owner searches and tokens');

  await post({ AllVersions: true, Refresh: true });
  await action(owner, renewed, 409);
  await next.waitFor({ state: 'hidden' });
  await visible(owner, 'prime 1080p');
  const restarted = await action(owner);
  await next.waitFor();
  assertCalls('prime', 'extra', 'prime', 'prime');
  pass(
    'external refresh invalidates the open picker, preserves results and recovers via Search again'
  );

  calls.length = 0;
  await createUser('limited', user);
  await action(owner, restarted.AIOStreamsGroups.token, 409);
  await next.waitFor({ state: 'hidden' });
  await visible(owner, 'prime 1080p');
  assertCalls();
  const changed = await action(owner);
  await next.waitFor();
  await action(owner, changed.AIOStreamsGroups.token);
  await visible(owner, 'extra 2160p');
  assertCalls('prime', 'extra');
  await page.close();
  pass(
    'changing a saved configuration invalidates the open step and applies the new limit after refresh'
  );
}

async function edgeCases() {
  for (const scenario of [
    'episode',
    'empty',
    'limited',
    'automatic',
    'parallel',
    'dynamic',
    'default',
  ]) {
    calls.length = 0;
    const picker = await openPicker(await createUser(scenario));
    const { page, body, next } = picker;
    if (scenario === 'episode') {
      // The late SEL exclusion drops the only primary stream. This opens
      // the automatic backup. The fourth group still requires a click.
      const token = groupState(body, 4, [
        'automatic',
        'ineligible',
        'automatic',
        'stopped',
      ]);
      await visible(picker, 'extra 2160p');
      assertCalls('prime', 'extra');
      await action(picker, token);
      await visible(picker, 'extra 2160p', 'last 720p');
      pass(
        'episode lookup, late SEL exclusion, automatic backup and manual next group'
      );
    } else if (scenario === 'empty') {
      await visible(picker);
      const after = await action(picker, body.AIOStreamsGroups.token);
      await visible(picker);
      assert.equal(after.AIOStreamsGroups.nextGroup, 4);
      assertCalls('prime', 'extra');
      await action(picker, after.AIOStreamsGroups.token);
      await visible(picker, 'last 720p');
      pass('empty primary and empty fallback both allow the next group');
    } else if (scenario === 'limited') {
      await visible(picker, 'prime 1080p');
      const after = await action(picker, body.AIOStreamsGroups.token);
      await page
        .locator('[data-ui=version]')
        .filter({ hasText: '2160p' })
        .waitFor();
      await visible(picker, 'extra 2160p');
      await action(picker, after.AIOStreamsGroups.token);
      await visible(picker, 'extra 2160p');
      pass('global limit reapplied to the combined ranked results');
    } else {
      if (scenario === 'automatic') {
        groupState(body, undefined, [
          'automatic',
          'ineligible',
          'automatic',
          'automatic',
        ]);
        await visible(picker, 'extra 2160p', 'prime 1080p', 'last 720p');
      } else {
        assert.equal(body.AIOStreamsGroups, undefined);
        if (scenario !== 'parallel')
          await visible(picker, 'extra 2160p', 'prime 1080p', 'last 720p');
        else await visible(picker, 'prime 1080p');
      }
      pass('no manual search in ' + scenario + ' mode');
    }
    await next.waitFor({ state: 'hidden' });
    assert.deepEqual([...calls].sort(), ['extra', 'last', 'prime']);
    await page.close();
  }
}

try {
  await start();
  await manual();
  await edgeCases();
} finally {
  await stop();
}
