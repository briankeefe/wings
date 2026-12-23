import assert from 'node:assert/strict';
import {button, draft, origin, run, status as chatStatus} from './browser.mjs';

await run('topic-loading', async ({context, page, screenshot}) => {
  const skeleton = page.locator('#topics-skeleton');
  const rows = page.locator('#topics-rows-state');
  const fixture = page.getByRole('button', {name: /^Fixture Matrix topic\b/});
  const status = page.getByRole('status').and(page.locator('#topics-status'));
  let gate = Promise.withResolvers();
  let listingHeld = Promise.withResolvers();
  let hold = true;
  let drop;
  let rejectChat = false;
  let firstChatAttempt;
  let failFirstChatAttempt;
  let dropped = 0;
  let submissions = 0;
  const retry = button(page, 'Retry');
  await page.routeWebSocket('**/api/ws?*', socket => {
    const upstream = socket.connectToServer();
    const listing = new Set();
    drop = () => socket.close();
    socket.onMessage(async message => {
      const frame = JSON.parse(message);
      if (frame.method === 'prompt.submit') submissions++;
      if (rejectChat && frame.method === 'runtime.describe') {
        dropped++;
        if (dropped === 1) {
          firstChatAttempt.resolve();
          await failFirstChatAttempt.promise;
        }
        return socket.close();
      }
      if (frame.method === 'topic.list') listing.add(frame.id);
      upstream.send(message);
    });
    upstream.onMessage(async message => {
      if (listing.delete(JSON.parse(message).id) && hold) {
        listingHeld.resolve();
        await gate.promise;
      }
      socket.send(message);
    });
  });
  await page.goto(`${origin}/#/topics`);
  await skeleton.waitFor();
  assert.equal(await rows.getAttribute('aria-busy'), 'true');
  assert.equal(await status.textContent(), 'Connecting to Hermes…');
  assert.equal(await skeleton.getAttribute('aria-hidden'), 'true');
  assert.equal(await skeleton.getByRole('button').count(), 0);
  assert.equal(await fixture.count(), 0);
  const geometry = () =>
    skeleton.evaluate(node => {
      const {top, bottom} = node.getBoundingClientRect();
      const row = node.lastElementChild.getBoundingClientRect();
      return {
        top,
        bottom,
        lastTop: row.top,
        lastBottom: row.bottom,
        count: node.childElementCount
      };
    });
  const slow = await geometry();
  assert.ok(
    slow.count > 4 && slow.bottom >= page.viewportSize().height - 24,
    'Fill the visible Topics list'
  );
  assert.ok(
    slow.lastTop < slow.bottom && slow.lastBottom >= slow.bottom,
    'Clip only the last placeholder'
  );
  await screenshot('slow');
  const viewport = page.viewportSize();
  await page.setViewportSize({...viewport, height: viewport.height - 180});
  await page.waitForFunction(
    count =>
      document.querySelector('#topics-skeleton').childElementCount < count,
    slow.count
  );
  await page.setViewportSize(viewport);
  await page.waitForFunction(
    count =>
      document.querySelector('#topics-skeleton').childElementCount === count,
    slow.count
  );
  gate.resolve();
  await fixture.waitFor();
  assert.equal(await skeleton.isVisible(), false);
  assert.equal(await rows.getAttribute('aria-busy'), 'false');
  assert.equal(
    (await fixture.boundingBox()).y,
    slow.top,
    'First real row stays aligned'
  );

  gate = Promise.withResolvers();
  listingHeld = Promise.withResolvers();
  await drop();
  await listingHeld.promise;
  assert.equal(await page.locator('#topics-status').textContent(), '');
  assert.equal(await retry.count(), 0);
  await screenshot('reconnecting');
  assert.equal(await fixture.isVisible(), true);
  assert.equal((await fixture.boundingBox()).y, slow.top);
  assert.equal(await skeleton.isVisible(), false);
  assert.equal(await rows.getAttribute('aria-busy'), 'true');
  gate.resolve();
  await rows.and(page.locator('[aria-busy=false]')).waitFor();
  await fixture.click();
  await chatStatus(page, 'Ready');
  await draft(page).fill('Check the connection.');
  await button(page, 'Send').click();
  const reply = page.getByRole('article', {name: 'Assistant', exact: true});
  await reply.waitFor();
  await chatStatus(page, 'Ready');
  await draft(page).fill('Keep this unsent.');
  const feed = page.getByRole('region', {name: 'Message history'});
  const feedHeight = (await feed.boundingBox()).height;
  await context.setOffline(true);
  await chatStatus(page, 'Offline');
  await retry.waitFor();
  assert.equal(await button(page, 'Send').isEnabled(), false);
  await screenshot('offline');
  rejectChat = true;
  firstChatAttempt = Promise.withResolvers();
  failFirstChatAttempt = Promise.withResolvers();
  await context.setOffline(false);
  await firstChatAttempt.promise;
  await chatStatus(page, '');
  assert.equal(await retry.count(), 0);
  assert.equal((await feed.boundingBox()).height, feedHeight);
  assert.equal(await reply.isVisible(), true);
  failFirstChatAttempt.resolve();
  await chatStatus(page, 'Couldn’t connect to chat. Retrying…');
  assert.equal(
    dropped,
    2,
    'Two authenticated sockets failed before escalation'
  );
  assert.equal(await reply.isVisible(), true);
  assert.equal(await button(page, 'Send').isEnabled(), true);
  await screenshot('chat-unavailable');
  rejectChat = false;
  await retry.press('Enter');
  await chatStatus(page, 'Ready');
  assert.equal(await retry.count(), 0);
  assert.equal(await draft(page).inputValue(), 'Keep this unsent.');
  assert.equal(submissions, 1, 'Retry cannot submit or replay a message');

  await page.goto(`${origin}/#/topics`);

  // Freeze browser time so a real registry response can finish inside the reveal window.
  hold = false;
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.reload();
  await fixture.waitFor();
  assert.equal(await skeleton.isVisible(), false);
  await page.clock.runFor(200);
  assert.equal(
    await skeleton.isVisible(),
    false,
    'No delayed reveal after a fast load'
  );
  await screenshot('fast');

  let failAt = 'me';
  let checks = 0;
  await page.route('**/api/auth/*', route => {
    if (route.request().url().endsWith('/me')) checks++;
    if (route.request().url().endsWith(`/${failAt}`))
      return route.fulfill({
        contentType: 'text/html',
        body: '<p>private-host.invalid: private-ticket</p>'
      });
    return route.continue();
  });
  await page.reload();
  assert.equal(await status.textContent(), 'Connecting to Hermes…');
  assert.equal(await retry.count(), 0);
  await page.clock.resume();
  await retry.waitFor();
  assert.equal(checks, 2);
  assert.equal(
    await status.textContent(),
    'Couldn’t verify sign-in. Retrying…'
  );
  await screenshot('sign-in-unavailable');
  failAt = 'ws-ticket';
  const ticket = page.waitForResponse('**/api/auth/ws-ticket');
  await retry.click();
  await ticket;
  await page.locator('#topics-retry[aria-disabled=false]').waitFor();
  assert.equal(
    await status.textContent(),
    'Couldn’t verify sign-in. Retrying…'
  );
  failAt = '';
  hold = true;
  gate = Promise.withResolvers();
  listingHeld = Promise.withResolvers();
  await retry.click();
  await listingHeld.promise;
  assert.equal(await retry.isDisabled(), true);
  await retry.press('Enter');
  await page.clock.runFor(5000);
  gate.resolve();
  await fixture.waitFor();
  assert.equal(checks, 4, 'Retry coalesces with the in-flight connection');
  assert.equal(await retry.count(), 0);
  await context.clearCookies();
  await drop();
  await rows.and(page.locator('[aria-busy=true]')).waitFor();
  assert.equal(await page.locator('#topics-status').textContent(), '');
  await page.waitForURL(`${origin}/login?**`);
  return {
    slowPlaceholderRows: slow.count,
    dropped,
    submissions,
    firstRowShiftPx: 0,
    warmRowsRetained: true,
    fastReveal: false
  };
});
