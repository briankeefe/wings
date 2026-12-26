import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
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

await run('topic-open-unread', async ({page, context, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const names = [
    'Fixture Matrix topic',
    'Second regular topic',
    'Archived weather',
    'Late scheduled result'
  ];
  const db = new DatabaseSync(`${process.env.CHANNELS_TEST_FIXTURE}/topics.sqlite`, {readOnly: true});
  const ledger = db.prepare('SELECT seen FROM topic_unread_events WHERE topic=? AND event=?');
  const row = (tab, name) => tab.locator('button[data-topic-id]').filter({hasText: name});
  const count = (tab, name) => row(tab, name).locator('.unread-mark').evaluate(dot => dot.hidden ? 0 : parseInt(dot.textContent, 10));
  const unread = (tab, name, expected) => eventually(async () => await count(tab, name) === expected, `${name}: ${expected} unread`);
  const activate = locator => phone ? locator.tap() : locator.click();
  const back = async () => {
    if (phone) await activate(button(page, 'Back to Topics'));
    else await page.goBack();
    await page.locator('#app[data-page=topics]').waitFor({state: 'attached'});
    await page.waitForFunction(() => !document.documentElement.matches(':active-view-transition'));
  };
  const publish = async () => assert.equal((await page.request.post(`${process.env.CHANNELS_TEST_MODEL}/publish`)).status(), 200);
  const {cookies} = await context.storageState();
  const publisher = await context.browser().newContext({storageState: {cookies, origins: []}});
  const writer = await publisher.newPage();
  await writer.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      if (JSON.parse(raw).method !== 'topic.read') stock.send(raw);
    });
  });
  const send = async text => {
    const saved = writer.locator('#thread article[data-role=assistant]').filter({hasText: 'Fixture reply'});
    const before = await saved.count();
    await draft(writer).fill(text);
    await button(writer, 'Send').click();
    const reply = saved.nth(before);
    await reply.waitFor();
    await status(writer, 'Ready');
    const id = await reply.getAttribute('data-id');
    assert.match(id, /^[1-9]\d*$/);
    return `reply:${id}`;
  };
  await createTopic(writer, names[1]);
  await send('Produce a reply in a second regular topic.');
  const secondChat = writer.url();
  await publish();

  const reads = [];
  let listed, socket, failedTopic, heldTarget, heldTranscript = false, holdReads = true;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    socket = {close() { browser.close(); stock.close(); }};
    browser.onMessage(raw => {
      const {id, method, params} = JSON.parse(raw);
      if (method === 'topic.history' && params.session_id === failedTopic) {
        browser.send(JSON.stringify({jsonrpc: '2.0', id, error: {code: -32000, message: 'Topic unavailable', data: {reason: 'not_found'}}}));
        return;
      }
      if (method === 'session.transcript' && params.session_id === heldTarget) {
        heldTranscript = true;
        return;
      }
      if (method === 'topic.read') {
        reads.push(params.event);
        if (holdReads) return;
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const {result} = JSON.parse(raw);
      if (result?.topics) listed = result.topics;
      browser.send(raw);
    });
  });
  await page.goto(`${origin}/#/topics`);
  for (const name of names) await unread(page, name, 1);
  const opening = names.map(name => listed.find(topic => topic.title === name));
  const state = (topic, event = topic.unread_events[0]) => ledger.get(topic.session_id, event)?.seen;

  // A cold route that never gains a verified binding cannot clear a topic.
  failedTopic = opening[0].session_id;
  await activate(row(page, names[0]));
  await status(page, 'History unavailable');
  await back();
  assert.deepEqual(reads, []);
  await unread(page, names[0], 1);
  failedTopic = undefined;

  const cache = await context.newPage();
  await cache.addInitScript(() => Object.defineProperty(document, 'hasFocus', {value: () => false}));
  try {
    for (const topic of opening) {
      await cache.goto(`${origin}/#/chat/${topic.session_id}`);
      await status(cache, 'Ready');
    }
  } finally {
    await cache.close();
    await page.bringToFront();
  }
  assert.deepEqual(reads, []);
  assert.ok(opening.every(topic => state(topic) === 0));
  const visits = [];
  for (const topic of opening) {
    await eventually(async () => (await recentHistoryRecords(page)).some(entry => entry.target === topic.history_target), `Warm history for ${topic.title}`);
    heldTarget = topic.history_target;
    heldTranscript = false;
    await activate(row(page, topic.title));
    await page.locator('#thread article').first().waitFor({state: 'attached'});
    const painted = await page.locator('#thread article').evaluateAll(rows => {
      const feed = document.querySelector('#feed').getBoundingClientRect();
      return rows.filter(row => {
        const box = row.getBoundingClientRect();
        return box.top < feed.bottom && box.bottom > feed.top;
      }).map(row => row.dataset.id);
    });
    assert.ok(painted.length, `Warm Chat presented for ${topic.title}`);
    await eventually(() => heldTranscript, 'Stock transcript was still blocked at first paint');
    await back();
    heldTarget = undefined;
    assert.equal(await count(page, topic.title), 0, 'The row clears on return, before delivery');
    assert.equal(state(topic), 0);
    visits.push({name: topic.title, event: topic.unread_events[0], painted});
  }
  await screenshot('returned-topics');

  await writer.goto(secondChat);
  await status(writer, 'Ready');
  const newer = await send('Arrive after the opening snapshot.');
  await publish();
  await unread(page, names[1], 1);
  assert.equal(state(opening[1], newer), 0);
  assert.equal(reads.includes(newer), false);
  await publisher.close();

  // Cut the transport before any original write commits. A fresh page must
  // replay off-chat with the durable set, not pick up the later event.
  holdReads = false;
  socket.close();
  await page.reload();
  for (const name of names) await unread(page, name, Number(name === names[1]));
  await eventually(() => opening.every(topic => state(topic) === 1), 'Stock committed all four queued receipts');
  assert.equal(state(opening[1], newer), 0);
  assert.equal(reads.includes(newer), false);
  const independent = await context.browser().newContext({storageState: {cookies, origins: []}});
  try {
    const reader = await independent.newPage();
    await reader.goto(`${origin}/#/topics`);
    for (const name of names) await unread(reader, name, Number(name === names[1]));
  } finally {
    await independent.close();
    db.close();
  }
  return {visits, newer, originalReceiptsCommitted: true, independentListingMatches: true};
});
