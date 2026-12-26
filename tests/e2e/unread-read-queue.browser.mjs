import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {rename, symlink} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {
  button,
  createTopic,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('unread-read-queue', async ({context, page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const topics = `${origin}/#/topics`;
  const prefix = 'channels.pending-topic-reads.v1/';
  const db = new DatabaseSync(
    `${process.env.CHANNELS_TEST_FIXTURE}/topics.sqlite`
  );
  const {id} = db.prepare('SELECT id FROM topics WHERE thread=8').get();
  const latest = 'reply:230';
  const seen = event =>
    db
      .prepare('SELECT seen FROM topic_unread_events WHERE topic=? AND event=?')
      .get(id, event)?.seen;
  const target = tab =>
    tab.getByRole('button', {name: /^Fixture Matrix topic\b/});
  const count = tab =>
    target(tab)
      .locator('.unread-mark')
      .evaluate(el => (el.hidden ? 0 : parseInt(el.textContent, 10)));
  const unread = (tab, n) =>
    eventually(async () => (await count(tab)) === n, `Topic has ${n} unread`);
  const receipts = tab =>
    tab.evaluate(
      prefix =>
        Object.keys(localStorage).filter(
          key => key.startsWith(prefix) && !key.endsWith('/fence')
        ),
      prefix
    );
  const reads = [];
  const listings = new Map();
  let sockets = 0;
  const wire = (tab, alternateProfile = false) =>
    tab.routeWebSocket('**/api/ws?*', browser => {
      const socket = ++sockets;
      const stock = browser.connectToServer();
      let describe;
      browser.onMessage(raw => {
        const frame = JSON.parse(raw);
        if (frame.method === 'runtime.describe') describe = frame.id;
        if (frame.method !== 'topic.read') return stock.send(raw);
        assert.equal(frame.params.session_id, id);
        reads.push({
          tab,
          socket,
          event: frame.params.event,
          accept: () => stock.send(raw),
          drop() {
            browser.close();
            stock.close();
          }
        });
      });
      stock.onMessage(raw => {
        const frame = JSON.parse(raw);
        if (Array.isArray(frame.result?.topics))
          listings.set(socket, (listings.get(socket) ?? 0) + 1);
        if (
          alternateProfile &&
          describe === frame.id &&
          frame.result?.profile_id
        ) {
          frame.result.profile_id += '-alternate';
          browser.send(JSON.stringify(frame));
        } else browser.send(raw);
      });
    });
  const attempt = async (index, event) => {
    await eventually(() => reads[index], `Held read ${index + 1} for ${event}`);
    assert.equal(reads[index].event, event);
    return reads[index];
  };
  const badges = tab => tab.evaluate(() => window.fixtureBadges);
  await context.addInitScript(topicId => {
    window.fixtureBadges = [];
    navigator.setAppBadge = async count => window.fixtureBadges.push(count);
    const observer = new MutationObserver(() => {
      if (
        !document.querySelector(
          `[data-topic-id="${topicId}"] .unread-mark:not([hidden])`
        )
      )
        return;
      window.fixtureDotAppeared = true;
      observer.disconnect();
    });
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['hidden']
    });
  }, id);
  await page.emulateMedia({reducedMotion: 'reduce'});
  await wire(page);
  await page.goto(topics);
  await unread(page, 3);
  await createTopic(page, 'Other topic');
  const leave = async () => {
    if (phone) await button(page, 'Back to Topics').click();
    else await button(page, 'Other topic').click();
  };
  const open = async () => {
    await page.bringToFront();
    await page.goto(topics);
    await target(page).click();
    await status(page, 'Ready');
  };
  const {
    CHANNELS_ACTIVE_ASSETS: active,
    CHANNELS_CURRENT_ASSETS: current,
    CHANNELS_PREVIOUS_ASSETS: previous
  } = process.env;
  const switchAssets = async assets => {
    await symlink(assets, `${active}.next`, 'dir');
    await rename(`${active}.next`, active);
  };
  if (previous) {
    await open();
    await attempt(0, latest);
    await leave();
    await unread(page, 3);
    assert.equal(seen(latest), 0);
    await screenshot('before-held');
    await switchAssets(current);
    await page.reload();
    reads.length = 0;
  }

  await open();
  const first = await attempt(0, latest);
  assert.equal(await page.locator('#latest-unread').textContent(), '');
  await leave();
  await unread(page, 0);
  assert.equal((await badges(page)).at(-1), 0);
  assert.equal(seen(latest), 0, 'Neither capture waited for stock commit');
  const [saved] = await receipts(page);
  assert.match(saved, new RegExp(`/${id}/${latest}$`));
  assert.equal((await receipts(page)).length, 1);
  await screenshot('after-held');

  const elsewhere = page.url();
  const hasLock = async key =>
    (await navigator.locks.query()).held.some(lock => lock.name === key);
  // The fixture still holds the request. With the socket open, the lock is
  // released only after the actual client deadline, not a synthetic RPC error.
  assert.equal(await page.evaluate(hasLock, saved), true);
  const badgeStart = (await badges(page)).length;
  const beforeDeadline = listings.get(first.socket);
  await page.waitForFunction(
    async key =>
      !(await navigator.locks.query()).held.some(lock => lock.name === key),
    saved,
    {timeout: 14000}
  );
  const repeated = await attempt(1, latest);
  assert.equal(repeated.socket, first.socket, 'A normal listing retried on the healthy socket');
  assert.ok(listings.get(first.socket) > beforeDeadline);
  await page.waitForFunction(
    async key => !(await navigator.locks.query()).held.some(lock => lock.name === key),
    saved,
    {timeout: 14000}
  );
  const afterDeadline = listings.get(first.socket);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await eventually(
    () => listings.get(first.socket) > afterDeadline,
    'Another normal listing arrived after the second deadline'
  );
  assert.equal(sockets, first.socket);
  assert.equal(reads.length, 2, 'No retry loop after two stalled sends');
  assert.deepEqual(
    await receipts(page),
    [saved],
    'The timed-out receipt stayed queued'
  );
  assert.equal(page.url(), elsewhere);
  assert.equal(await count(page), 0, 'No Topics dot after the deadline');
  assert.ok((await badges(page)).slice(badgeStart).every(n => n === 0));
  assert.equal(seen(latest), 0, 'Stock did not commit the held read');
  await screenshot('after-timeout');

  first.drop();
  const reconnect = await attempt(2, latest);
  assert.notEqual(reconnect.socket, first.socket);
  assert.equal(page.url(), elsewhere);
  await unread(page, 0);
  assert.equal(seen(latest), 0);

  await page.reload();
  const reopened = await attempt(3, latest);
  assert.notEqual(reopened.socket, reconnect.socket);
  assert.equal(page.url(), elsewhere);
  await unread(page, 0);
  assert.ok(
    (await badges(page)).length && (await badges(page)).every(n => n === 0),
    'No app badge flash during reload'
  );
  assert.equal(
    await page.evaluate(() => window.fixtureDotAppeared),
    undefined,
    'No Topics dot flash during reload'
  );
  assert.equal(seen(latest), 0);

  await page.evaluate(key => {
    localStorage.setItem(key.replace(/230$/, '228'), String(Date.now() - 1000));
    localStorage.setItem(key.replace(/230$/, '226'), 'invalid');
    localStorage.setItem(key.replace(/230$/, '0'), String(Date.now() + 1000));
  }, saved);
  const peer = await context.newPage();
  await wire(peer);
  await peer.goto(topics);
  await unread(peer, 0);
  assert.deepEqual(
    await receipts(peer),
    [saved],
    'Stale and malformed receipts were discarded'
  );
  assert.equal(
    reads.length,
    4,
    'A second tab did not dispatch the held receipt again'
  );

  const newRow = Number(
    execFileSync(
      process.env.CHANNELS_CACHE_PYTHON,
      [
        '-B',
        fileURLToPath(new URL('./topic-cache.seed.py', import.meta.url)),
        process.env.CHANNELS_CACHE_SESSION,
        'append'
      ],
      {
        env: {
          ...process.env,
          HERMES_HOME: process.env.CHANNELS_CACHE_PROFILE,
          PYTHONPATH: process.env.CHANNELS_CACHE_HERMES
        }
      }
    )
  );
  const fresh = `reply:${newRow}`;
  db.prepare(
    'INSERT INTO topic_unread_events(topic,event,stamp,seen) VALUES (?,?,?,0)'
  ).run(id, fresh, Date.now() / 1000);
  await peer.bringToFront();
  await peer.reload();
  await unread(peer, 1);
  assert.equal(seen(latest), 0);
  assert.equal(seen(fresh), 0);
  assert.equal(reads.length, 4);
  reopened.accept();
  await eventually(
    () => seen(latest) === 1,
    'Stock exact read committed off-topic'
  );
  await eventually(
    async () => (await receipts(peer)).length === 0,
    'An authoritative listing retired the durable receipt'
  );
  await unread(peer, 1);
  assert.equal(seen(fresh), 0);
  assert.deepEqual(
    reads.map(read => read.event),
    [latest, latest, latest, latest]
  );
  await peer.close();

  const denied = await context.newPage();
  await denied.addInitScript(prefix => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith(prefix))
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return set.call(this, key, value);
    };
  }, prefix);
  await wire(denied);
  await denied.goto(topics);
  await unread(denied, 1);
  await target(denied).click();
  await attempt(4, fresh);
  assert.equal(await denied.locator('#latest-unread').textContent(), '');
  assert.deepEqual(await receipts(denied), []);
  await denied.close();
  await page.goto(topics);
  await unread(page, 1);
  assert.equal(
    reads.length,
    5,
    'Storage denial did not replay on another page'
  );

  await open();
  await attempt(5, fresh);
  await leave();
  await unread(page, 0);
  assert.equal((await receipts(page)).length, 1);
  await page.goto('about:blank');
  if (previous) {
    await switchAssets(previous);
    await page.goto(topics);
    await unread(page, 1);
    await page.goto('about:blank');
    await switchAssets(current);
  }

  // The same browser storage, authentic stock cookies and topic IDs must not
  // replay under a different verified account or profile. Change only the
  // corresponding input reported to the test tab, not stock's fixture state.
  for (const scope of ['account', 'profile']) {
    const tab = await context.newPage();
    await wire(tab, scope === 'profile');
    if (scope === 'account')
      await tab.route('**/api/auth/me', async route => {
        const response = await route.fetch();
        const identity = await response.json();
        await route.fulfill({
          response,
          json: {...identity, user_id: `${identity.user_id}-alternate`}
        });
      });
    await tab.goto(topics);
    await unread(tab, 1);
    assert.equal(reads.length, 6, `No read on another ${scope}`);
    assert.equal((await receipts(tab)).length, 1);
    await tab.close();
  }

  await page.goto(topics);
  await attempt(6, fresh);
  await unread(page, 0);
  const logout = await context.newPage();
  await wire(logout);
  await logout.goto(topics);
  await unread(logout, 0);
  assert.equal(
    reads.length,
    7,
    'The signing-out tab did not duplicate the held read'
  );
  await button(logout, 'App settings').click();
  await button(logout, 'Sign out').click();
  await Promise.all([
    logout.waitForURL('**/login**'),
    page.waitForURL('**/login**')
  ]);
  assert.deepEqual(await receipts(page), []);
  assert.equal(seen(fresh), 0);
  assert.equal(
    (await context.request.get(`${origin}/api/auth/me`)).status(),
    401
  );
  db.close();
  return {
    before: previous ? 'legacy count 3 while exact write held' : null,
    after: 'count 0 while exact write held; stock unread unchanged',
    timeout:
      'same-socket retry on the next listing, no retry loop, durable receipt retained without re-badging',
    reconnect:
      'new socket and page reload replay off-topic, no app badge flash',
    exact: 'legacy batch retired, separately listed unseen event still unread',
    storage:
      'account and profile isolation, tab contention, stale/corrupt data, quota refusal, sign-out'
  };
});
