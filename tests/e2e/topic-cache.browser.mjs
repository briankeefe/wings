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
  const storageAccess = [];
  await page.exposeFunction('recordHistoryStorage', access => {
    storageAccess.push(access);
  });
  await page.addInitScript(key => {
    if (!sessionStorage.getItem('test.seeded')) {
      localStorage.setItem(
        key,
        '{"topics":[{"preview":[{"text":"Old transcript"}]}]}'
      );
      sessionStorage.setItem('test.seeded', '1');
    }
    for (const method of ['getItem', 'setItem', 'removeItem']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (name, value) {
        if (
          name === key ||
          (method === 'setItem' &&
            /Garden (?:note|reply)|garden reply/.test(value))
        )
          void window.recordHistoryStorage(method);
        return original.apply(this, arguments);
      };
    }
  }, key);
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
  let hold, holdBinding, matrixTopic;
  let changedProfile = false;
  await page.routeWebSocket('**/api/ws?*', socket => {
    const server = socket.connectToServer();
    const requests = new Map();
    let describe;
    socket.onMessage(raw => {
      const request = JSON.parse(raw);
      if (request.method === 'runtime.describe') describe = request.id;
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
        holdBinding &&
        request.method === 'topic.history' &&
        request.params.session_id === matrixTopic
      )
        requests.set(request.id, {binding: holdBinding});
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
      if (changedProfile && reply.id === describe && reply.result?.profile_id) {
        reply.result.profile_id += '-changed';
        socket.send(JSON.stringify(reply));
        return;
      }
      const frame = requests.get(reply.id);
      if (frame?.binding) {
        requests.delete(reply.id);
        frame.binding.result = reply.result;
        await frame.binding.promise;
        socket.send(raw);
        return;
      }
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
  const legacyEntry = () => page.evaluate(key => localStorage[key], key);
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
  matrixTopic = background.find(frame => frame.method === 'topic.history')
    .params.session_id;
  assert.equal(await page.getByText('Old transcript').count(), 0);
  assert.equal(await legacyEntry(), undefined, 'Upgrade purges the legacy key');
  assert.ok(storageAccess.includes('removeItem'));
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
  const appendedRow = String(change('append')).trim();
  assert.match(appendedRow, /^\d+$/);
  const registry = new DatabaseSync(
    `${process.env.CHANNELS_TEST_FIXTURE}/topics.sqlite`
  );
  registry.exec("UPDATE topics SET recent=unixepoch('now')+1 WHERE thread=8");
  registry
    .prepare(
      `UPDATE scheduled_unread SET event=?, stamp=unixepoch('now')+1, seen=0
       WHERE topic=(SELECT id FROM topics WHERE thread=8)`
    )
    .run(`reply:${appendedRow}`);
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
  await unread().waitFor();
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
  await unread().waitFor();
  await settings();
  assert.equal(await setting().count(), 0);
  await screenshot('app-settings');
  await page.locator('#app-back').click();
  const persisted = async () =>
    (await context.storageState({indexedDB: true})).origins;
  const beforePreview = await persisted();
  const binding = (holdBinding = Promise.withResolvers());
  await open();
  await eventually(
    () => binding.result?.target === session,
    'The real foreground topic.history reply is held'
  );
  await messages.last().getByText('New garden reply', {exact: true}).waitFor();
  assert.equal(await messages.count(), 60);
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(await page.locator('#search').isDisabled(), true);
  assert.equal(
    await page.getByRole('button', {name: 'Message actions'}).count(),
    0
  );
  assert.ok(!background.some(frame => frame.method === 'topic.read'));
  assert.deepEqual(await persisted(), beforePreview);
  await screenshot('cached-before-live');
  holdBinding = undefined;
  binding.resolve();
  await status(page, 'Ready');
  await eventually(
    () => background.some(frame => frame.method === 'topic.read'),
    'Only validated history acknowledges the unread reply'
  );
  assert.equal(
    await button(messages.last(), 'Message actions').count(),
    1,
    'Validated history restores message actions'
  );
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
  hold = Promise.withResolvers();
  frames.length = 0;
  await page.reload();
  await eventually(
    () => frames.some(frame => frame.rows > 0),
    'Cold reload fetched stock history'
  );
  assert.equal(await messages.count(), 0, 'Reload cannot paint from memory');
  assert.equal(
    frames.find(frame => frame.method === 'session.transcript').held,
    false
  );
  hold.resolve();
  hold = undefined;
  await status(page, 'Ready');
  const reload = {
    ...stats(),
    resumeBytes: frames
      .filter(frame => frame.method === 'session.resume')
      .reduce((sum, frame) => sum + frame.bytes, 0)
  };
  assert.equal(reload.rows, 232);
  assert.match(await messages.last().textContent(), /New garden reply/);
  await context.setOffline(true);
  await status(page, 'Offline. Reconnecting when back online…');
  assert.match(await messages.last().textContent(), /New garden reply/);
  frames.length = 0;
  await context.setOffline(false);
  await status(page, 'Ready');
  assert.match(await messages.last().textContent(), /New garden reply/);
  assert.equal(stats().rows, 0, 'Reconnect validates the in-memory prefix');
  assert.ok(frames.some(frame => frame.held));

  // Stock has one account and profile in this fixture. Change only the
  // reported identity to exercise reconnect with the same topic and binding.
  for (const boundary of ['account', 'profile']) {
    await context.setOffline(true);
    await status(page, 'Offline. Reconnecting when back online…');
    if (boundary === 'account')
      await page.route('**/api/auth/me', async route => {
        const response = await route.fetch();
        const identity = await response.json();
        await route.fulfill({
          response,
          json: {...identity, user_id: `${identity.user_id}-changed`}
        });
      });
    else changedProfile = true;
    frames.length = 0;
    hold = Promise.withResolvers();
    await context.setOffline(false);
    await eventually(
      () => frames.some(frame => frame.rows > 0),
      `${boundary} change fetched a cold transcript`
    );
    assert.equal(await messages.count(), 0, `${boundary} cleared old history`);
    assert.equal(
      frames.find(frame => frame.method === 'session.transcript').held,
      false
    );
    hold.resolve();
    hold = undefined;
    await status(page, 'Ready');
  }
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
  await openTopicSettings();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  await status(page, 'Ready');
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await messages.first().textContent(), 'Rewritten garden note');
  // Signing out must invalidate another running Wings page as well.
  const peer = await context.newPage();
  await peer.goto(bookmark);
  await status(peer, 'Ready');
  await page.bringToFront();
  await leave();
  await settings();
  await button(page, 'Sign out').click();
  await page.waitForURL('**/login**');
  await peer.waitForURL('**/login**');
  assert.equal(await peer.locator('#thread article').count(), 0);
  await peer.close();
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
  await openTopicSettings();
  await button(page, 'Delete topic').click();
  await button(page, 'Confirm').click();
  await topic().waitFor({state: 'detached'});
  await page.goto(bookmark);
  await page.waitForURL('**/#/topics');
  assert.equal(await messages.count(), 0);

  // A direct unauthenticated bookmark cannot show history.
  await context.clearCookies();
  await page.goto(bookmark.replace('/#', '/index.html#'));
  await page.waitForURL(url => url.pathname === '/login');
  assert.equal(await messages.count(), 0);
  assert.equal(await legacyEntry(), undefined);
  assert.deepEqual([...new Set(storageAccess)], ['removeItem']);
  return {cold, firstOpen, firstPaintMs, warm, append, reload};
});
