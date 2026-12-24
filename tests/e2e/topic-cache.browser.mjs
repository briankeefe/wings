import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {
  button,
  draft,
  createTopic,
  eventually,
  origin,
  recentHistoryRecords,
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
    if (sessionStorage.getItem('test.cold-history')) {
      sessionStorage.removeItem('test.cold-history');
      indexedDB.open = () => {
        throw new DOMException('Fixture storage blocked', 'SecurityError');
      };
      const measure = () => {
        const feed = document.getElementById('feed');
        if (!feed?.querySelector('article'))
          return requestAnimationFrame(measure);
        window.firstGap =
          feed.scrollHeight - feed.clientHeight - feed.scrollTop;
      };
      requestAnimationFrame(measure);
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
  let hold, holdBinding, matrixTopic, receiptWindow;
  let changedProfile = false;
  let transcriptDelay = 0;
  let sockets = 0;
  await page.routeWebSocket('**/api/ws?*', socket => {
    sockets++;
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
          'prompt.submit',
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
      if (receiptWindow && request.method === 'prompt.receipt') {
        const shot = receiptWindow;
        const index = shot.requests++;
        shot.first ??= performance.now();
        shot.peak = Math.max(shot.peak, ++shot.inFlight);
        requests.set(request.id, {receipt: shot, index});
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
      if (frame?.receipt) {
        requests.delete(reply.id);
        const {receipt, index} = frame;
        await delay(150);
        if (index === 0) await receipt.second.promise;
        receipt.inFlight--;
        receipt.order.push(index);
        socket.send(raw);
        if (index === 1) receipt.second.resolve();
        return;
      }
      if (frame) {
        requests.delete(reply.id);
        frame.bytes += Buffer.byteLength(raw);
        frame.rows = reply.result?.rows?.length;
        frame.reset = reply.result?.reset;
        if (transcriptDelay && frame.method === 'session.transcript')
          await delay(transcriptDelay);
        if (
          hold &&
          frame.method === 'session.transcript' &&
          (!hold.once || !hold.frame)
        ) {
          hold.frame = frame;
          await hold.promise;
        }
      }
      socket.send(raw);
    });
  });
  const legacyEntry = () => page.evaluate(key => localStorage[key], key);
  const diskEntry = async () =>
    (await recentHistoryRecords(page)).find(entry => entry.id === matrixTopic);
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
  await eventually(
    diskEntry,
    'Unopened topic was saved by bounded background work'
  );
  assert.equal(await page.getByText('Old transcript').count(), 0);
  assert.equal(await legacyEntry(), undefined, 'Upgrade purges the legacy key');
  assert.ok(storageAccess.includes('removeItem'));
  const unread = () =>
    page.getByRole('button', {name: /Fixture Matrix topic.*\b1 unread\b/})
      .locator('.unread-mark');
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
  const feed = page.locator('#feed');
  const gap = () =>
    feed.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  const firstGaps = [];
  for (const ms of [0, 120, 300]) {
    transcriptDelay = ms;
    await page.evaluate(() => sessionStorage.setItem('test.cold-history', '1'));
    await page.reload();
    await status(page, 'Ready');
    await page.waitForFunction(() => window.firstGap !== undefined);
    const firstGap = await page.evaluate(() => window.firstGap);
    firstGaps.push(firstGap);
    assert.equal(await messages.count(), 230);
    assert.ok(firstGap <= 1, `First paint at ${ms} ms: ${firstGap}px from end`);
    assert.ok((await gap()) <= 1, 'A cold bookmark stays at latest');
  }
  transcriptDelay = 0;
  // Return to a storage-enabled page for the remaining cache checks.
  await page.reload();
  await status(page, 'Ready');
  await createTopic(page, 'Other topic');
  if (phone) await leave();
  await open();
  await status(page, 'Ready');
  const old = messages.nth(43);
  await old.evaluate(row => {
    row.closest('#feed').scrollTop = row.offsetTop + 9;
  });
  const previousY = (await old.boundingBox()).y;
  const latest = button(page, 'Jump to latest');
  const back = button(page, 'Return to place');
  await latest.waitFor();
  await leave();
  assert.equal(await back.isVisible(), false);
  await open();
  await status(page, 'Ready');
  await back.waitFor();
  assert.ok((await gap()) <= 1, 'An older place never overrides latest');
  await screenshot('return-place');
  const viewport = page.viewportSize();
  await page.setViewportSize({...viewport, height: viewport.height - 120});
  await eventually(
    async () => (await gap()) <= 1,
    'Resize keeps latest visible'
  );
  assert.ok(
    await back.isVisible(),
    'Resizing does not discard the older place'
  );
  await page.setViewportSize(viewport);
  await eventually(
    async () => (await gap()) <= 1,
    'Restore keeps latest visible'
  );
  await back.click();
  assert.ok(Math.abs((await old.boundingBox()).y - previousY) <= 1);
  await latest.click();
  assert.ok((await gap()) <= 1);
  await leave();
  if (phone) await button(page, 'Other topic').click();
  await status(page, 'Ready');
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
      `UPDATE scheduled_unread SET event=?, stamp=unixepoch('now')+1,
       unread_count=CASE WHEN seen=1 THEN 1 ELSE unread_count+1 END, seen=0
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
  await eventually(
    async () => (await diskEntry())?.preview.at(-1)?.id === Number(appendedRow),
    'Background append updated IndexedDB before the topic opened'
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
  const abandoned = (hold = {...Promise.withResolvers(), once: true});
  const socketCount = sockets;
  await open();
  await eventually(() => abandoned.frame, 'First A transcript reply is held');
  await messages.last().getByText('New garden reply', {exact: true}).waitFor();
  await draft(page).fill('Do not submit after leaving');
  await button(page, 'Send').click();
  await page.getByText('Do not submit after leaving', {exact: true}).waitFor();
  if (phone) await page.locator('#topics-back').click();
  await button(page, 'Other topic').click();
  await status(page, 'Ready');
  assert.equal(
    sockets,
    socketCount,
    'B uses the existing authenticated socket'
  );
  assert.equal(await draft(page).inputValue(), 'Keep this unsent draft');
  await draft(page).fill('B is editable while A is held');
  if (phone) await leave();
  await unread().waitFor();
  const reopened = (hold = {...Promise.withResolvers(), once: true});
  await open();
  await eventually(() => reopened.frame, 'New A issued its own history read');
  assert.equal(await draft(page).inputValue(), 'Do not submit after leaving');
  const beforeRelease = frames.length;
  abandoned.resolve();
  // Flush the released frame and give any stale pagination/receipt/read a turn.
  await delay(75);
  assert.equal(frames.length, beforeRelease);
  assert.ok(!background.some(frame => frame.method === 'prompt.submit'));
  assert.ok(!background.some(frame => frame.method === 'topic.read'));
  assert.equal(await page.locator('#search').isDisabled(), true);
  await draft(page).fill('');
  await leave();
  reopened.resolve();
  hold = undefined;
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
  const latestRow = Number(String(change('append')).trim());
  await open();
  await status(page, 'Ready');
  const append = stats();
  assert.equal(append.rows, 1);
  assert.match(await messages.last().textContent(), /New garden reply/);
  await eventually(
    async () =>
      (await recentHistoryRecords(page)).some(entry =>
        entry.preview?.some(row => row.id === latestRow)
      ),
    'Appended row was committed to IndexedDB'
  );
  hold = Promise.withResolvers();
  frames.length = 0;
  await page.reload();
  await eventually(
    () => frames.some(frame => frame.rows > 0),
    'Oversize disk preview still requests the stock transcript'
  );
  assert.equal(
    await messages.count(),
    60,
    'Reload renders a bounded saved tail'
  );
  assert.equal(await page.locator('#search').isDisabled(), true);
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
  await status(page, 'Offline');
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
    await status(page, 'Offline');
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
      await diskEntry(),
      undefined,
      `${boundary} removed old disk text`
    );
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
  // Resume the real fixture identity before checking actual admission receipts.
  changedProfile = false;
  await page.unroute('**/api/auth/me');
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await messages.first().textContent(), 'Rewritten garden note');
  const sendNote = async text => {
    await draft(page).fill(text);
    await button(page, 'Send').click();
    await messages.last().getByText('Fixture reply', {exact: true}).waitFor();
    await status(page, 'Ready');
  };
  await sendNote('Newest context note');
  await eventually(async () => {
    const saved = await diskEntry();
    return (
      saved?.target !== session &&
      saved?.preview.some(row => row.role === 'separator') &&
      saved.preview.some(row => row.text === 'Newest context note')
    );
  }, 'Fresh binding keeps its earlier messages as archive, not its active context');
  const archive = (hold = {...Promise.withResolvers(), once: true});
  background.length = 0;
  await page.evaluate(() => sessionStorage.setItem('test.cold-history', '1'));
  await page.reload();
  await eventually(
    () => archive.frame,
    'Older segment is held after the proxy'
  );
  const newest = messages.getByText('Newest context note', {exact: true});
  await newest.waitFor();
  assert.equal(await messages.count(), 2);
  assert.equal(await page.locator('#thread .message-actions').count(), 0);
  assert.equal(await page.locator('#search').isDisabled(), true);
  assert.equal(await page.locator('#files').isDisabled(), true);
  assert.ok(!background.some(frame => frame.method === 'topic.read'));
  await draft(page).fill('Keep editing while the archive loads');
  const latestPosition = (await newest.boundingBox()).y;
  const bottomGap = await messages
    .last()
    .evaluate(
      row =>
        document.querySelector('#feed').getBoundingClientRect().bottom -
        row.getBoundingClientRect().bottom
    );
  assert.ok(
    bottomGap < 48,
    `Short latest segment was not bottom-aligned: ${bottomGap}`
  );
  archive.resolve();
  hold = undefined;
  await status(page, 'Ready');
  assert.equal(await messages.first().textContent(), 'Rewritten garden note');
  assert.equal(await messages.count(), 3);
  const latestPositionShift = (await newest.boundingBox()).y - latestPosition;
  assert.ok(Math.abs(latestPositionShift) <= 1);
  assert.equal(
    await draft(page).inputValue(),
    'Keep editing while the archive loads'
  );
  assert.equal(await page.locator('#search').isDisabled(), false);
  assert.equal(await page.locator('#files').isDisabled(), false);
  for (let i = 2; i <= 8; i++) await sendNote(`Receipt turn ${i}`);
  receiptWindow = {
    first: null,
    requests: 0,
    inFlight: 0,
    peak: 0,
    order: [],
    second: Promise.withResolvers()
  };
  await page.reload();
  await status(page, 'Ready');
  const receiptLatencyMs = Math.round(performance.now() - receiptWindow.first);
  assert.equal(receiptWindow.requests, 8);
  assert.equal(receiptWindow.peak, 4);
  assert.notEqual(receiptWindow.order[0], 0, 'A later receipt arrived first');
  assert.equal(await messages.count(), 17);
  assert.deepEqual(
    await page
      .locator('#thread article[data-role="user"]')
      .evaluateAll(rows =>
        rows.map(
          row => row.querySelector(':scope > p:not(.file-note)')?.textContent
        )
      ),
    [
      'Rewritten garden note',
      'Newest context note',
      ...Array.from({length: 7}, (_, i) => `Receipt turn ${i + 2}`)
    ]
  );
  receiptWindow = undefined;
  // Signing out must invalidate another running Wings page as well.
  const peer = await context.newPage();
  await peer.goto(bookmark);
  await status(peer, 'Ready');
  await page.bringToFront();
  await leave();
  await settings();
  const beforeLogout = await recentHistoryRecords(page);
  const stamp = beforeLogout.find(record => record.generation)?.generation;
  assert.ok(stamp && beforeLogout.some(record => record.preview?.length));
  const holder = await context.newPage();
  await holder.route(`${origin}/history-lock-fixture`, route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<title>History lock fixture</title>'
    })
  );
  await holder.goto(`${origin}/history-lock-fixture`);
  await holder.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('channels.recent-history.v1');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('history', 'readwrite');
          const store = tx.objectStore('history');
          let release = false;
          window.releaseHistoryLock = () => {
            release = true;
            return window.historyLockDone;
          };
          window.historyLockDone = new Promise((done, fail) => {
            tx.oncomplete = () => {
              db.close();
              done();
            };
            tx.onabort = () => {
              db.close();
              fail(tx.error);
            };
          });
          function tick() {
            resolve();
            if (!release) store.get('').onsuccess = tick;
          }
          store.get('').onsuccess = tick;
        };
      })
  );
  await page.bringToFront();
  const logoutStarted = performance.now();
  await button(page, 'Sign out').click();
  await page.waitForURL('**/login**', {timeout: 4000});
  const logoutNavigationMs = Math.round(performance.now() - logoutStarted);
  await peer.waitForURL('**/login**');
  assert.equal(await peer.locator('#thread article').count(), 0);
  // The lock was still held through both login navigations, so the logout
  // tab could not have deleted the contents before leaving the document.
  const lockReleased = performance.now();
  await holder.evaluate(() => window.releaseHistoryLock());
  await eventually(
    async () => (await recentHistoryRecords(holder)).length === 0,
    'Queued purge removed raw records after navigation, before another login'
  );
  const logoutPurgeMs = Math.round(performance.now() - lockReleased);
  await holder.close();
  assert.deepEqual(
    await recentHistoryRecords(page),
    [],
    'Sign-out purged IndexedDB'
  );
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
  await eventually(
    diskEntry,
    'Re-authenticated history was saved before deletion'
  );
  const afterLogout = await recentHistoryRecords(page);
  assert.notEqual(
    afterLogout.find(record => record.generation)?.generation,
    stamp
  );
  await page.evaluate(async stamp => {
    const worker = (
      await navigator.serviceWorker.getRegistration('/recent-history-worker.js')
    ).active;
    const channel = new MessageChannel();
    await new Promise(resolve => {
      channel.port1.onmessage = resolve;
      worker.postMessage(stamp, [channel.port2]);
    });
    channel.port1.close();
  }, stamp);
  assert.ok(
    await diskEntry(),
    'A delayed old purge cannot erase the new generation'
  );
  await openTopicSettings();
  await button(page, 'Delete topic').click();
  await button(page, 'Confirm').click();
  await topic().waitFor({state: 'detached'});
  await eventually(
    async () => !(await diskEntry()),
    'Deleted topic removed from IndexedDB'
  );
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
  return {
    cold,
    firstOpen,
    firstGaps,
    firstPaintMs,
    warm,
    append,
    reload,
    latestPositionShift,
    receiptLatencyMs,
    logoutNavigationMs,
    logoutPurgeMs
  };
});
