import assert from 'node:assert/strict';
import {button, draft, eventually, origin, recentHistoryRecords, run, status} from './browser.mjs';

await run('visible-unread', async ({page, context, screenshot}) => {
  const baseline = process.env.CHANNELS_VISIBLE_BEFORE === '1';
  const phone = process.argv[2] === 'phone';
  const start = performance.now();
  const now = () => Math.round(performance.now() - start);
  const timeline = {};
  const reads = new Map();
  const firstListed = new Map();
  const publish = () => page.request.post(`${process.env.CHANNELS_TEST_MODEL}/publish`);
  let listing, gate, heldRead;
  const hold = (method, digit) => (gate = {method, segment: 'local-' + digit.repeat(64)});
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const gates = new Map();
    browser.onMessage(raw => {
      const {id, method, params} = JSON.parse(raw);
      if (gate && method === gate.method && params.session_id === gate.segment && !gate.claimed) {
        gate.claimed = true;
        gates.set(id, gate);
      }
      if (method === 'topic.read') {
        reads.set(params.event, now());
        if (heldRead?.event === params.event && !heldRead.release) {
          heldRead.release = () => stock.send(raw);
          return;
        }
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const {id, result} = JSON.parse(raw);
      if (Array.isArray(result?.topics)) {
        listing = result.topics;
        for (const topic of listing)
          for (const event of topic.unread_events)
            if (!firstListed.has(event)) firstListed.set(event, now());
      }
      if (gates.has(id)) {
        const held = gates.get(id);
        gates.delete(id);
        held.heldAt = now();
        held.release = () => browser.send(raw);
      } else browser.send(raw);
    });
  });
  const screenshotTopics = async state => {
    // The compact Back transition can still paint old Chat over the Topics DOM.
    await page.waitForFunction(() => !document.documentElement.matches(':active-view-transition'));
    await screenshot(state);
  };
  const matrix = name => page.locator('button[data-topic-id]').filter({hasText: name});
  const row = text => page.locator('#thread article').filter({hasText: text});
  const exact = name => page.getByRole('button', {name});
  const openTopics = async () => {
    if (phone) await button(page, 'Back to Topics').click();
    else await page.goBack();
    await page.waitForURL('**/#/topics');
    await page.locator('#app[data-page="topics"]').waitFor({state: 'attached'});
  };
  const isInView = locator => locator.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const clip = document.querySelector('#feed').getBoundingClientRect();
    const top = Math.max(rect.top, clip.top);
    const bottom = Math.min(rect.bottom, clip.bottom);
    return bottom > top && element.contains(document.elementFromPoint(
      rect.left + rect.width / 2, (top + bottom) / 2
    ));
  });
  const assertUnread = (name, unread) => eventually(async () => {
    const hidden = await matrix(name).locator('.unread-mark').getAttribute('hidden');
    return (hidden === null) === unread;
  }, `${name} local unread=${unread}`);
  const release = (held, timings, field) => {
    timings[field] = now();
    held.release();
  };

  await page.goto(`${origin}/#/topics`);
  const replyTopic = 'Fixture Matrix topic';
  await exact(/^Fixture Matrix topic\b.*1 unread/).waitFor();
  const replyMeta = listing.find(topic => topic.title === replyTopic);
  const replyEvent = replyMeta.unread_events[0];
  const replyRow = row('The survey is ready for review.');
  await eventually(async () => (await recentHistoryRecords(page)).some(record =>
    record.preview?.some(item => item.id === Number(replyEvent.slice(6)))
  ), 'Warm preview persisted before opening');
  const prefix = hold('session.transcript', 'c');
  await page.goto(`${origin}/#/chat/${replyMeta.session_id}`);
  await eventually(() => prefix.release, 'Held active transcript proof');
  await replyRow.waitFor();
  assert.equal(await isInView(replyRow), true);
  assert.equal(reads.has(replyEvent), false, 'Warm disk preview alone cannot mark read');
  await assertUnread(replyTopic, true);
  const reply = (timeline.warmReply = {warmPaintObserved: now(), proofHeld: prefix.heldAt});
  const older = hold('session.transcript', 'a');
  const receipt = (heldRead = {event: replyEvent});
  release(prefix, reply, 'proofReleased');
  await eventually(() => older.release, 'Held unrelated archived transcript');
  if (!baseline) await eventually(() => reads.has(replyEvent), 'Exact visible warm reply read with archive held');
  else assert.equal(reads.has(replyEvent), false);
  assert.equal(await isInView(replyRow), true);
  await assertUnread(replyTopic, baseline);
  reply.archivedTranscriptHeld = older.heldAt;
  reply.readDispatched = reads.get(replyEvent) ?? null;
  await screenshot('reply-chat');
  await openTopics();
  reply.leftChat = now();
  await assertUnread(replyTopic, baseline);
  await screenshotTopics('reply-topics');
  release(older, reply, 'archivedTranscriptReleased');
  if (receipt.release) release(receipt, reply, 'readDeliveredToServer');

  const cron = 'b'.repeat(32);
  const scheduledTopic = 'Archived weather';
  const scheduled = (timeline.scheduledNotification = {});
  const oldest = hold('session.transcript', 'e');
  const cronReceipt = (heldRead = {event: cron});
  const scheduledRow = row('The ridge weather report is ready.');
  const scheduledId = listing.find(topic => topic.title === scheduledTopic).session_id;
  await page.goto(`${origin}/#/chat/${scheduledId}/scheduled/${cron}`);
  await eventually(() => oldest.release, 'Held the context older than the notification target');
  scheduled.olderTranscriptHeld = oldest.heldAt;
  if (!baseline) {
    await scheduledRow.waitFor();
    assert.equal(await isInView(scheduledRow), true);
    scheduled.exactRowVisibleObserved = now();
    await eventually(() => reads.has(cron), 'Exact scheduled admission read before older context');
  } else assert.equal(await scheduledRow.count(), 0, 'Baseline waits before showing the exact notification target');
  await assertUnread(scheduledTopic, baseline);
  scheduled.readDispatched = reads.get(cron) ?? null;
  await screenshot('scheduled-chat');
  await openTopics();
  scheduled.leftChat = now();
  await assertUnread(scheduledTopic, baseline);
  await screenshotTopics('scheduled-topics');
  release(oldest, scheduled, 'olderTranscriptReleased');
  if (cronReceipt.release) release(cronReceipt, scheduled, 'readDeliveredToServer');

  await exact(/^Late scheduled result\b/).click();
  await status(page, 'Ready');
  const lateRow = row('The afternoon weather report is ready.');
  assert.equal(await isInView(lateRow), true);
  const late = (timeline.lateScheduled = {exactRowVisibleObserved: now()});
  if (!baseline) {
    await button(page, 'Topic actions').click();
    await button(page, 'Topic settings').click();
    await button(page, 'Start fresh').click();
    await button(page, 'Confirm start fresh').click();
    await status(page, 'Ready');
    await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  }
  await openTopics();
  late.leftChat = now();
  assert.equal((await publish()).status(), 200);
  late.projectionPublished = now();
  const lateEvent = 'd'.repeat(32);
  await eventually(() => firstListed.has(lateEvent), 'Stock listed the published scheduled event');
  late.firstListed = firstListed.get(lateEvent);
  if (baseline) {
    await assertUnread('Late scheduled result', true);
    assert.equal(reads.has(lateEvent), false);
    late.readDispatched = null;
    return timeline;
  }
  await eventually(() => reads.has(lateEvent), 'Late scheduled listing consumes the exact earlier sighting off-chat');
  late.readDispatched = reads.get(lateEvent);
  await assertUnread('Late scheduled result', false);
  assert.deepEqual([...reads.keys()], [replyEvent, cron, lateEvent]);

  // Use real persisted admissions and deliberately identical assistant text.
  const {cookies} = await context.storageState();
  const senderContext = await context.browser().newContext({storageState: {cookies, origins: []}});
  let targetId, newerId;
  try {
    const sender = await senderContext.newPage();
    // Observe persisted sends without consuming the other client's unread.
    await sender.routeWebSocket('**/api/ws?*', browser => {
      const stock = browser.connectToServer();
      browser.onMessage(raw => {
        if (JSON.parse(raw).method !== 'topic.read') stock.send(raw);
      });
    });
    await sender.goto(`${origin}/#/chat/${replyMeta.session_id}`);
    await status(sender, 'Ready');
    const identical = sender.locator('#thread article[data-role=assistant]').filter({hasText: 'Fixture reply'});
    for (const [i, text] of [
      [0, 'Confirm the field note.'],
      [1, Array.from({length: 45}, (_, index) => `Field note line ${index + 1}`).join('\n')]
    ]) {
      await draft(sender).fill(text);
      await button(sender, 'Send').click();
      await identical.nth(i).waitFor();
      await status(sender, 'Ready');
    }
    targetId = await identical.first().getAttribute('data-id');
    newerId = await identical.last().getAttribute('data-id');
    assert.match(targetId, /^[1-9]\d*$/);
    assert.match(newerId, /^[1-9]\d*$/);
  } finally {
    await senderContext.close();
    await page.bringToFront();
  }
  assert.equal((await publish()).status(), 200);
  await exact(/^Fixture Matrix topic\b.*2 unread/).waitFor();
  const pending = hold('prompt.receipt', 'c');
  const targetEvent = `reply:${targetId}`;
  const target = page.locator(`#thread article[data-id="${targetId}"]`);
  const newer = page.locator(`#thread article[data-id="${newerId}"]`);
  await page.goto(`${origin}/#/chat/${replyMeta.session_id}/reply/${targetId}`);
  await eventually(() => pending.release, 'Held a stock prompt receipt');
  await target.waitFor();
  assert.equal(await isInView(target), true);
  assert.equal(await isInView(newer), false, 'Identical newer reply is not the notification target');
  await eventually(() => reads.has(targetEvent), 'Verified reply read while the prompt receipt was held');
  assert.equal(reads.has(`reply:${newerId}`), false);
  await page.locator('#latest-unread').filter({hasText: '1 unread'}).waitFor({state: 'attached'});
  const explicit = (timeline.replyNotification = {
    receiptHeld: pending.heldAt,
    exactRowVisibleObserved: now(),
    readDispatched: reads.get(targetEvent)
  });
  release(pending, explicit, 'receiptReleased');
  await status(page, 'Ready');
  assert.equal(await isInView(target), true, 'Receipt and archive settlement preserve the exact landing');

  // Headless Chromium does not blur or hide this page when another target is raised.
  // Exercise the browser-reported gates without changing any Wings state.
  const nextPaint = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))
  ));
  await page.evaluate(() => Object.defineProperty(document, 'hasFocus', {
    configurable: true, value: () => false
  }));
  await newer.evaluate(element => element.scrollIntoView({block: 'center'}));
  await nextPaint();
  assert.equal(await isInView(newer), true);
  assert.equal(reads.has(`reply:${newerId}`), false, 'Unfocused exact row stays unread');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    delete document.hasFocus;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await nextPaint();
  assert.equal(reads.has(`reply:${newerId}`), false, 'Hidden exact row stays unread');
  explicit.newerVisibleWithGateClosed = now();
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await eventually(() => reads.has(`reply:${newerId}`), 'Returning to visible Chat clears without another scroll');
  explicit.newerReadWithGateOpen = reads.get(`reply:${newerId}`);
  return timeline;
});
