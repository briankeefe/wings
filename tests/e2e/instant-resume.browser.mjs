import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {
  button,
  createTopic,
  draft,
  eventually,
  origin,
  recentHistoryRecords,
  run,
  status
} from './browser.mjs';

const key = 'channels.webapp.resume.v1';
const stockSession = process.env.CHANNELS_CACHE_SESSION;
const pathToTopics = `${origin}/#/topics`;
const thread = page => page.locator('#thread article');
const garden = page => page.getByRole('button', {name: /Fixture Matrix topic/});
const saved = page =>
  page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
const scrollTo = (page, id, offset = -7) =>
  page.locator('#feed').evaluate(
    (feed, {id, offset}) => {
      const row = feed.querySelector(`article[data-id="${id}"]`);
      feed.scrollTop = row.offsetTop - offset;
    },
    {id, offset}
  );
const position = (page, id) =>
  page.locator('#feed').evaluate((feed, id) => {
    const row = feed.querySelector(`article[data-id="${id}"]`);
    return {
      offset: row ? row.offsetTop - feed.scrollTop : null,
      gap: feed.scrollHeight - feed.clientHeight - feed.scrollTop
    };
  }, id);
const near = (actual, expected, description) => {
  assert.equal(typeof actual, 'number', description);
  assert.ok(
    Math.abs(actual - expected) <= 2,
    `${description}: ${actual} vs ${expected}`
  );
};

await run('instant-resume', async ({context, page, screenshot}) => {
  let gate, topicId, scheduledEvent;
  const methods = [];
  await context.routeWebSocket('**/api/ws?*', socket => {
    const server = socket.connectToServer();
    const pending = new Map();
    socket.onMessage(raw => {
      const request = JSON.parse(raw);
      methods.push(request.method);
      if (gate?.listing && request.method === 'topic.list')
        pending.set(request.id, gate.listing);
      if (
        gate &&
        request.params?.session_id === topicId &&
        request.method === 'topic.history'
      )
        pending.set(request.id, gate.binding);
      if (
        gate &&
        request.params?.session_id === stockSession &&
        request.method === 'session.transcript'
      )
        pending.set(request.id, gate.transcript);
      server.send(raw);
    });
    server.onMessage(async raw => {
      const frame = JSON.parse(raw);
      const {id} = frame;
      const hold = pending.get(id);
      if (hold) {
        pending.delete(id);
        hold.seen = true;
        await hold.promise;
      }
      if (scheduledEvent && Array.isArray(frame.result?.rows)) {
        const note = frame.result.rows.find(
          row => row.text === 'Garden note 030'
        );
        if (note) {
          note.display_kind = 'internal_notification';
          note.display_metadata = {
            completion_note: ['["cron","resume fixture"]'],
            completion_admission: scheduledEvent
          };
          return socket.send(JSON.stringify(frame));
        }
      }
      socket.send(raw);
    });
  });
  await context.addInitScript(() => {
    const trace = (window.resumeTrace = {topics: false});
    const inspect = () => {
      const app = document.getElementById('app');
      const feed = document.getElementById('feed');
      if (
        app?.dataset.page === 'topics' &&
        document.querySelector('#topic-rows button')
      )
        trace.topics = true;
      const rows = feed?.querySelectorAll('article');
      if (rows?.length && feed.clientHeight && !trace.first) {
        const row = Array.from(rows).find(
          row => row.offsetTop + row.offsetHeight > feed.scrollTop
        );
        trace.first = {
          ms: performance.now(),
          count: rows.length,
          id: Number(row.dataset.id),
          offset: row.offsetTop - feed.scrollTop,
          gap: feed.scrollHeight - feed.clientHeight - feed.scrollTop,
          focus: document.activeElement.tagName
        };
      }
      if (
        document.getElementById('chat-status')?.textContent === 'Ready' &&
        rows?.length
      )
        trace.verifiedMs = performance.now();
      else requestAnimationFrame(inspect);
    };
    requestAnimationFrame(inspect);
  });

  await page.goto(`${origin}/`);
  if (process.argv[2] === 'desktop') {
    await status(page, 'Ready');
    assert.match(
      page.url(),
      /#\/chat\//,
      'First desktop launch keeps its default topic'
    );
  } else await page.waitForURL(pathToTopics);

  await createTopic(page, 'Other topic');
  const otherBookmark = page.url();
  await page.goto(pathToTopics);
  await garden(page).click();
  await status(page, 'Ready');
  const bookmark = page.url();
  topicId = decodeURIComponent(new URL(bookmark).hash.slice('#/chat/'.length));
  const idFor = async (p, reply) =>
    Number(
      await thread(p)
        .filter({hasText: `Garden reply ${reply}`})
        .getAttribute('data-id')
    );
  const point = await idFor(page, 100);
  const later = await idFor(page, 105);
  const early = await idFor(page, '015');
  await eventually(
    async () =>
      (await recentHistoryRecords(page)).some(row => row.id === topicId),
    'Warm recent window persisted'
  );
  await draft(page).fill('Only this tab keeps this draft');
  await scrollTo(page, point);
  // Rearm a real unread projection after the initial warm visit acknowledged it.
  const db = new DatabaseSync(
    join(process.env.CHANNELS_TEST_FIXTURE, 'topics.sqlite')
  );
  db.exec('BEGIN');
  for (const table of ['topic_unread_events', 'scheduled_unread'])
    db.prepare(`UPDATE ${table} SET seen=0 WHERE topic=?`).run(topicId);
  db.exec('COMMIT');
  db.close();
  const marker = await eventually(async () => {
    const value = await saved(page);
    return value?.place?.id === point && value;
  }, 'Verified reading position saved');
  assert.deepEqual(Object.keys(marker).sort(), [
    'fence',
    'id',
    'place',
    'scope'
  ]);
  assert.deepEqual(marker.place, {id: point, offset: -7});
  await screenshot('before-close');
  await page.close();

  const open = async path => {
    const tab = await context.newPage();
    tab.setDefaultTimeout(12_000);
    await tab.goto(`${origin}${path}`);
    return tab;
  };
  const closeLaunchedChat = async tab => {
    if (process.argv[2] !== 'phone') return;
    // Chromium sends the same native close request for Escape and Android Back.
    await tab.keyboard.press('Escape');
    await tab.waitForURL(pathToTopics);
    await garden(tab).waitFor();
    assert.equal((await saved(tab)).id, null);
  };
  gate = {
    binding: Promise.withResolvers(),
    transcript: Promise.withResolvers()
  };
  const held = gate;
  methods.length = 0;
  const reopened = await open('/');
  await eventually(
    () => held.binding.seen,
    'Fresh root verifies the exact binding'
  );
  assert.equal(await thread(reopened).count(), 0);
  held.binding.resolve();
  await eventually(
    () => held.transcript.seen,
    'Stock transcript verification held'
  );
  const first = await eventually(
    () => reopened.evaluate(() => resumeTrace.first),
    'Recent window paints before transcript verification'
  );
  assert.equal(reopened.url(), bookmark);
  assert.equal(first.id, point);
  assert.equal(first.count, 60);
  assert.equal(first.focus, 'BODY');
  near(first.offset, marker.place.offset, 'First visible cached offset');
  assert.equal(await reopened.evaluate(() => resumeTrace.topics), false);
  assert.equal(await draft(reopened).inputValue(), '');
  assert.equal(await reopened.locator('#search').isDisabled(), true);
  assert.ok(!methods.includes('topic.read'));
  await reopened.screenshot({
    path: join(
      process.env.CHANNELS_TEST_ARTIFACTS,
      `instant-resume-${process.argv[2]}-after-held.png`
    )
  });
  // Scrolling while confirmation is held wins over the original saved position.
  await scrollTo(reopened, later);
  gate = null;
  held.transcript.resolve();
  await status(reopened, 'Ready');
  near(
    (await position(reopened, later)).offset,
    -7,
    'Manual cached scroll survives reconciliation'
  );
  const trace = await eventually(async () => {
    const value = await reopened.evaluate(() => resumeTrace);
    return value.verifiedMs && value;
  }, 'Measured first verified frame');
  assert.ok(trace.verifiedMs > first.ms);

  // Ordinary foreground and a socket reconnect both retain the mounted view.
  await reopened.evaluate(() => {
    window.retainedRow = document.querySelector('#thread article');
  });
  await context.setOffline(true);
  await status(reopened, 'Offline');
  assert.equal(await reopened.evaluate(() => retainedRow.isConnected), true);
  await context.setOffline(false);
  await status(reopened, 'Ready');
  assert.equal(await reopened.evaluate(() => retainedRow.isConnected), true);
  near((await position(reopened, later)).offset, -7, 'Reconnect position');

  await button(reopened, 'Search').click();
  await reopened.locator('#keyword').fill('Garden reply 015');
  await reopened.locator('#find').evaluate(form => form.requestSubmit());
  await reopened.getByRole('button', {name: /Garden reply 015/}).click();
  assert.equal(
    await reopened.locator('#thread .matched').getAttribute('data-id'),
    String(early)
  );
  await scrollTo(reopened, early);
  await eventually(
    async () => (await saved(reopened))?.place?.id === early,
    'Position outside the disk tail saved'
  );
  await reopened.close();

  gate = {
    binding: Promise.withResolvers(),
    transcript: Promise.withResolvers()
  };
  const older = gate;
  older.binding.resolve();
  const index = await open('/index.html');
  await eventually(
    () => older.transcript.seen,
    'Index launch holds stock transcript'
  );
  assert.equal(
    await thread(index).count(),
    0,
    'Do not flash the tail while the saved older row is missing'
  );
  gate = null;
  older.transcript.resolve();
  await status(index, 'Ready');
  const oldFirst = await eventually(
    () => index.evaluate(() => resumeTrace.first),
    'Older position first paint'
  );
  assert.equal(oldFirst.id, early);
  near(
    oldFirst.offset,
    -7,
    'Older position restored on first available transcript'
  );
  assert.equal(await index.evaluate(() => resumeTrace.topics), false);

  // The headless runner disables Chromium BFCache; exercise the production
  // lifecycle handlers with persisted page transitions, then real reauth.
  await index.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: true}))
  );
  assert.equal(await thread(index).count(), 0);
  await index.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true}))
  );
  await status(index, 'Ready');
  near(
    (await position(index, early)).offset,
    -7,
    'BFCache handler restores only after reauth and binding'
  );

  scheduledEvent = '1'.repeat(32);
  const scheduled = await open(
    `/${new URL(bookmark).hash}/scheduled/${scheduledEvent}`
  );
  await status(scheduled, 'Ready');
  const result = scheduled.getByRole('article', {name: 'Scheduled result'});
  const scheduledTop =
    (await result.boundingBox()).y -
    (await scheduled.locator('#feed').boundingBox()).y;
  near(scheduledTop, 0, 'Explicit scheduled result wins over saved place');
  assert.equal(
    await scheduled
      .locator('#feed')
      .evaluate(feed => feed === document.activeElement),
    false
  );
  scheduledEvent = undefined;
  await scheduled.close();

  const direct = await open(`/${new URL(bookmark).hash}`);
  await status(direct, 'Ready');
  near(
    (await position(direct, early)).gap,
    0,
    'A chat bookmark opens at latest'
  );
  await closeLaunchedChat(direct);
  await direct.close();

  const peer = await open(`/${new URL(otherBookmark).hash}`);
  await status(peer, 'Ready');
  const peerRecord = await eventually(async () => {
    const value = await saved(peer);
    return value && value.id !== topicId && value;
  }, 'Peer chose a different topic');
  await index.bringToFront();
  await scrollTo(index, later);
  await index.close();
  assert.deepEqual(
    await saved(peer),
    peerRecord,
    'An old tab teardown did not replace a newer route'
  );
  const resumedPeer = await open('/');
  await status(resumedPeer, 'Ready');
  assert.equal(resumedPeer.url(), otherBookmark);
  // Explicit browser Back to Topics is intent even from the desktop rail.
  await peer.goto(pathToTopics);
  await garden(peer).click();
  await status(peer, 'Ready');
  await peer.goBack();
  await peer.waitForURL(pathToTopics);
  await eventually(
    async () => (await saved(peer))?.id === null,
    'Topics records explicit intent'
  );
  await resumedPeer.close();
  const topics = await open('/index.html');
  await topics.waitForURL(`${origin}/index.html#/topics`);
  assert.equal(await thread(topics).count(), 0);

  await topics.evaluate(
    ({key, marker}) => {
      localStorage.setItem(
        key,
        JSON.stringify({...marker, fence: `local-${'1'.repeat(64)}`})
      );
    },
    {key, marker}
  );
  const stale = await open('/');
  await stale.waitForURL(pathToTopics);
  assert.equal(await thread(stale).count(), 0);
  assert.equal(await saved(stale), null);
  await stale.evaluate(
    ({key, marker}) => {
      localStorage.setItem(
        key,
        JSON.stringify({...marker, place: {id: 'wrong', offset: 0}})
      );
    },
    {key, marker}
  );
  const malformed = await open('/');
  await malformed.waitForURL(pathToTopics);
  assert.equal(await thread(malformed).count(), 0);

  await malformed.evaluate(
    ({key, marker}) => {
      localStorage.setItem(key, JSON.stringify(marker));
    },
    {key, marker}
  );
  const auth = Promise.withResolvers();
  const authRoute = async route => {
    auth.seen = true;
    await auth.promise;
    await route.continue();
  };
  const authPath = '**/api/auth/me';
  await context.route(authPath, authRoute, {times: 1});
  gate = {
    listing: Promise.withResolvers(),
    binding: Promise.withResolvers(),
    transcript: Promise.withResolvers()
  };
  const identity = gate;
  identity.binding.resolve();
  identity.transcript.resolve();
  const guarded = await open('/');
  await eventually(() => auth.seen, 'Stock identity request held');
  await guarded.locator('#topics-skeleton').waitFor();
  assert.equal(await guarded.locator('.identity .brand').isVisible(), true);
  assert.equal(await thread(guarded).count(), 0);
  assert.equal(await guarded.locator('#topic-rows button').count(), 0);
  auth.resolve();
  await eventually(
    () => identity.listing.seen,
    'Authorized Topics response held'
  );
  assert.equal(await thread(guarded).count(), 0);
  assert.equal(await guarded.locator('#topic-rows button').count(), 0);
  gate = null;
  identity.listing.resolve();
  await status(guarded, 'Ready');
  near(
    (await position(guarded, point)).offset,
    -7,
    'Auth and listing release the saved place'
  );
  await closeLaunchedChat(guarded);
  await guarded.close();

  const blocked = await context.newPage();
  await blocked.addInitScript(key => {
    for (const method of ['getItem', 'setItem', 'removeItem']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (name, ...args) {
        if (name === key)
          throw new DOMException('Storage blocked', 'SecurityError');
        return original.call(this, name, ...args);
      };
    }
  }, key);
  await blocked.goto(`${origin}/`);
  await blocked.waitForURL(pathToTopics);
  await garden(blocked).click();
  await status(blocked, 'Ready');
  near(
    (await position(blocked, early)).gap,
    0,
    'Explicit navigation works without metadata storage'
  );

  return {
    first,
    verifiedMs: trace.verifiedMs,
    olderFirst: oldFirst,
    manualScrollAndReconnectOffset: -7
  };
});
