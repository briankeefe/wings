import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {
  button,
  draft,
  createTopic,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('topic-cache', async ({context, page, screenshot}) => {
  const key = 'channels.topic-history.v1';
  const session = process.env.CHANNELS_CACHE_SESSION;
  const change = action =>
    execFileSync(
      process.env.CHANNELS_CACHE_PYTHON,
      [
        '-B',
        fileURLToPath(new URL('./topic-cache.seed.py', import.meta.url)),
        session,
        action
      ],
      {
        env: {
          ...process.env,
          HERMES_HOME: process.env.CHANNELS_CACHE_PROFILE,
          PYTHONPATH: process.env.CHANNELS_CACHE_HERMES
        }
      }
    );
  const frames = [];
  const background = [];
  let hold;
  await page.routeWebSocket('**/api/ws?*', socket => {
    const server = socket.connectToServer();
    const requests = new Map();
    socket.onMessage(raw => {
      const request = JSON.parse(raw);
      if (
        [
          'topic.history',
          'topic.read',
          'topic.initialize',
          'session.resume',
          'session.transcript'
        ].includes(request.method)
      )
        background.push(request);
      if (
        request.params?.session_id === session &&
        ['session.transcript', 'session.resume'].includes(request.method)
      ) {
        const frame = {
          method: request.method,
          bytes: Buffer.byteLength(raw),
          order: request.params.order,
          held: Boolean(request.params.cursor)
        };
        requests.set(request.id, frame);
        frames.push(frame);
      }
      server.send(raw);
    });
    server.onMessage(async raw => {
      const reply = JSON.parse(raw);
      const frame = requests.get(reply.id);
      if (frame) {
        requests.delete(reply.id);
        frame.bytes += Buffer.byteLength(raw);
        frame.rows = reply.result?.rows?.length;
        frame.reset = reply.result?.reset;
        if (hold && frame.method === 'session.transcript') await hold.promise;
      }
      socket.send(raw);
    });
  });
  const cache = () =>
    page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  const topic = () => page.getByRole('button', {name: /Fixture Matrix topic/});
  const open = async () => {
    frames.length = 0;
    await topic().click();
  };
  const phone = process.argv[2] === 'phone';
  const leave = async () => {
    if (phone) await page.locator('#topics-back').click();
    else {
      await button(page, 'Other topic').click();
      await status(page, 'Ready');
    }
  };
  const messages = page.locator('#thread article');
  const stats = () => {
    const transcript = frames.filter(
      frame => frame.method === 'session.transcript'
    );
    return {
      requests: transcript.length,
      bytes: transcript.reduce((sum, frame) => sum + frame.bytes, 0),
      rows: transcript.reduce((sum, frame) => sum + frame.rows, 0)
    };
  };
  const setting = () =>
    page.getByRole('switch', {name: 'Save history on this device'});
  const settings = () => button(page, 'App settings').click();
  const openTopicSettings = async () => {
    await button(page, 'Topic actions').click();
    await button(page, 'Topic settings').click();
  };

  await page.goto(`${origin}/#/topics`);
  await topic().waitFor();
  await eventually(
    () => frames.some(frame => frame.rows === 0),
    'Unopened topic was warmed on Topics'
  );
  const cold = stats();
  assert.equal(cold.rows, 230);
  assert.equal(cold.requests, 4);
  assert.equal(await messages.count(), 0);
  assert.equal(await cache(), null, 'Prefetch does not opt in to storage');
  const unread = () => topic().getByText('1', {exact: true});
  await unread().waitFor();
  assert.ok(
    background.every(frame =>
      ['topic.history', 'session.transcript'].includes(frame.method)
    )
  );
  hold = Promise.withResolvers();
  const clicked = performance.now();
  await open();
  await messages.last().getByText('Garden reply 115', {exact: true}).waitFor();
  const firstPaintMs = performance.now() - clicked;
  assert.equal(await messages.count(), 60);
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.ok(!background.some(frame => frame.method === 'topic.read'));
  hold.resolve();
  hold = undefined;
  await status(page, 'Ready');
  await page
    .locator('#topic-rows button')
    .filter({hasText: 'Fixture Matrix topic'})
    .locator('.unread-mark[hidden]')
    .waitFor({state: 'attached'});
  const firstOpen = stats();
  assert.equal(
    firstOpen.requests,
    1,
    'Read acknowledgement does not refetch history'
  );
  assert.equal(firstOpen.rows, 0);
  const bookmark = page.url();
  await createTopic(page, 'Other topic');
  await draft(page).fill('Keep this unsent draft');
  const focused = await draft(page).evaluate(
    el => el === document.activeElement
  );
  background.length = 0;
  frames.length = 0;
  change('append');
  const registry = new DatabaseSync(
    `${process.env.CHANNELS_TEST_FIXTURE}/topics.sqlite`
  );
  registry.exec("UPDATE topics SET recent=unixepoch('now')+1 WHERE thread=8");
  registry.close();
  await eventually(
    () => frames.some(frame => frame.rows === 1),
    'Changed topic was incrementally warmed while another chat was active'
  );
  await eventually(
    () => frames.some(frame => frame.rows === 0),
    'Delta finished'
  );
  assert.equal(await draft(page).inputValue(), 'Keep this unsent draft');
  assert.equal(
    await draft(page).evaluate(el => el === document.activeElement),
    focused
  );
  assert.ok(
    background.every(frame =>
      ['topic.history', 'session.transcript'].includes(frame.method)
    )
  );
  if (phone) await leave();
  hold = Promise.withResolvers();
  await open();
  await messages.last().getByText('New garden reply', {exact: true}).waitFor();
  if (phone) await page.locator('#topics-back').click();
  await button(page, 'Other topic').click();
  hold.resolve();
  hold = undefined;
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), 'Keep this unsent draft');
  if (phone) await leave();
  await unread().waitFor({state: 'hidden'});
  await settings();
  assert.equal(await setting().getAttribute('aria-checked'), 'false');
  await setting().click();
  await page.locator('#app-back').click();
  await open();
  await status(page, 'Ready');
  assert.equal((await cache()).topics.length, 1);
  assert.equal((await cache()).topics[0].preview.length, 60);
  await leave();
  hold = Promise.withResolvers();
  await open();
  await messages.last().getByText('New garden reply', {exact: true}).waitFor();
  assert.equal(await messages.count(), 60);
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(await page.locator('#search').isDisabled(), true);
  assert.equal(
    await page.getByRole('button', {name: 'Message actions'}).count(),
    0
  );
  await screenshot('cached-before-live');
  hold.resolve();
  hold = undefined;
  await status(page, 'Ready');
  const warm = stats();
  assert.equal(await messages.count(), 231);
  assert.equal(warm.requests, 1);
  assert.equal(warm.rows, 0);
  assert.ok(warm.bytes < cold.bytes / 10);
  assert.equal(await messages.first().textContent(), 'Garden note 001');
  await leave();
  change('append');
  await open();
  await status(page, 'Ready');
  const append = stats();
  assert.equal(append.rows, 1);
  assert.match(await messages.last().textContent(), /New garden reply/);
  const savedBeforeReload = (await cache())?.topics[0];
  frames.length = 0;
  await page.reload();
  await status(page, 'Ready');
  const reload = {
    ...stats(),
    resumeBytes: frames
      .filter(frame => frame.method === 'session.resume')
      .reduce((sum, frame) => sum + frame.bytes, 0)
  };
  assert.equal(
    reload.rows,
    0,
    JSON.stringify({
      before: savedBeforeReload?.parts.map(part => part?.rows.length),
      after: (await cache())?.topics[0]?.parts.map(part => part?.rows.length),
      frames
    })
  );
  assert.match(await messages.last().textContent(), /New garden reply/);
  await context.setOffline(true);
  await status(page, 'Offline. Reconnecting when back online…');
  assert.match(await messages.last().textContent(), /New garden reply/);
  await context.setOffline(false);
  await status(page, 'Ready');
  assert.match(await messages.last().textContent(), /New garden reply/);
  await leave();
  change('rewrite');
  await open();
  await status(page, 'Ready');
  assert.equal(
    frames.find(frame => frame.method === 'session.transcript').reset,
    true
  );
  assert.equal(await messages.count(), 1);
  assert.equal(await messages.first().textContent(), 'Rewritten garden note');
  assert.doesNotMatch(JSON.stringify(await cache()), /Garden reply 115/);

  await openTopicSettings();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  await status(page, 'Ready');
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await messages.first().textContent(), 'Rewritten garden note');
  const id = bookmark.split('/').at(-1);
  assert.ok((await cache()).topics.some(entry => entry.id === id));
  // Stock's password fixture is single-user. An old entry for a different
  // scope must never paint after normal authentication.
  await page.evaluate(key => {
    const value = JSON.parse(localStorage.getItem(key));
    value.scope = JSON.stringify([
      location.origin,
      'another operator',
      '/another/profile'
    ]);
    localStorage.setItem(key, JSON.stringify(value));
  }, key);
  hold = Promise.withResolvers();
  frames.length = 0;
  await page.reload();
  await eventually(
    () => frames.some(frame => frame.rows !== undefined),
    'Live history requested'
  );
  assert.equal(await messages.count(), 0);
  assert.equal(await cache(), null);
  hold.resolve();
  hold = undefined;
  await status(page, 'Ready');
  const cacheAgain = async () => {
    await leave();
    await settings();
    await setting().click();
    await page.locator('#app-back').click();
    await open();
    await status(page, 'Ready');
    assert.ok((await cache()).topics.some(entry => entry.id === id));
  };
  await cacheAgain();
  await leave();
  await settings();
  await button(page, 'Sign out').click();
  await page.waitForURL('**/login**');
  assert.equal(await cache(), null);
  assert.equal(
    (await context.request.get(`${origin}/api/auth/me`)).status(),
    401
  );
  assert.equal(
    (
      await context.request.post(`${origin}/auth/password-login`, {
        headers: {Origin: origin},
        data: {
          provider: 'basic',
          username: 'fixture',
          password: process.env.CHANNELS_TEST_PASSWORD,
          next: '/'
        }
      })
    ).status(),
    200
  );
  await page.goto(bookmark);
  await status(page, 'Ready');
  await cacheAgain();
  await openTopicSettings();
  await button(page, 'Delete topic').click();
  await button(page, 'Confirm').click();
  await eventually(
    async () => !(await cache())?.topics.some(entry => entry.id === id),
    'Deletion purged the deleted topic'
  );
  await page.goto(bookmark);
  await page.waitForURL('**/#/topics');
  assert.equal(await messages.count(), 0);

  // A denied stock auth probe purges even if the browser has an old bookmark.
  await context.clearCookies();
  await page.goto(bookmark.replace('/#', '/index.html#'));
  await page.waitForURL(url => url.pathname === '/login');
  assert.equal(await cache(), null);
  return {cold, firstOpen, firstPaintMs, warm, append, reload};
});
