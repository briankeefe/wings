import assert from 'node:assert/strict';
import {button, draft, eventually, origin, run, status} from './browser.mjs';

await run('unread-landing', async ({page, context, screenshot}) => {
  const baseline = process.env.CHANNELS_UNREAD_BASELINE === '1';
  const phone = process.argv[2] === 'phone';
  const archive = 'local-' + 'a'.repeat(64);
  const cron = 'c'.repeat(32);
  const reads = [];
  let releaseArchive, chat, firstListing;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const {method, params} = JSON.parse(raw);
      if (method === 'topic.read') reads.push(params.event);
      if (!baseline && releaseArchive === undefined && method === 'session.transcript' && params.session_id === archive) {
        releaseArchive = () => stock.send(raw);
      } else stock.send(raw);
    });
    stock.onMessage(raw => {
      const row = JSON.parse(raw).result?.topics?.find(topic => topic.title === 'Fixture Matrix topic');
      if (row?.unread_count === 3) firstListing ??= row;
      browser.send(raw);
    });
  });
  const row = (name, host = page) => host.getByRole('button', {name});
  const cluster = row(/^Fixture Matrix topic\b/);
  const unavailable = row(/^Unavailable history\b/);
  const paragraphs = text => page.locator('#thread article').filter({has: page.getByText(text, {exact: true})});
  const identical = paragraphs('The survey reply is ready.');
  const tail = paragraphs('Tail bookmark');
  const scheduled = paragraphs('Scheduled weather report');
  const position = element => element.evaluate(row => {
    const rect = row.getBoundingClientRect();
    const feed = document.querySelector('#feed').getBoundingClientRect();
    return {offset: rect.top - feed.top, visible: rect.bottom > feed.top && rect.top < feed.bottom};
  });
  const showTopics = () => phone ? button(page, 'Back to Topics').click() : page.goBack();
  const currentCount = count => page.locator('#latest-unread', {hasText: `${count} unread`}).waitFor({state: 'attached'});
  await page.goto(`${origin}/#/topics`);
  await page.getByRole('button', {name: /^Fixture Matrix topic\b.*3 unread/}).waitFor();
  await screenshot('cluster-topics');
  await cluster.click();
  chat = page.url();
  if (!baseline) {
    await eventually(() => Boolean(releaseArchive), 'The client requested the older transcript');
    assert.equal(await tail.count(), 0, 'No latest-context flash before the exact landing is verified');
    assert.deepEqual(reads, []);
    releaseArchive();
  }
  await status(page, 'Ready');
  await identical.first().waitFor();
  if (baseline) {
    assert.equal((await position(tail)).visible, true);
    assert.equal((await position(identical.first())).visible, false);
    await screenshot('cluster-open');
    return {landedOnLatest: true};
  }
  const first = identical.first();
  const firstEvent = `reply:${await first.getAttribute('data-id')}`;
  const lastEvent = `reply:${await identical.last().getAttribute('data-id')}`;
  assert.deepEqual(new Set(firstListing.unread_events), new Set([firstEvent, cron, lastEvent]));
  const landed = await position(first);
  assert.ok(landed.visible && landed.offset >= 0 && landed.offset <= 16, JSON.stringify(landed));
  assert.equal((await position(scheduled)).visible, false);
  assert.equal((await position(identical.last())).visible, false);
  await eventually(() => reads.length === 3, 'The listed set clears on open');
  assert.deepEqual(new Set(reads), new Set([firstEvent, cron, lastEvent]));
  await page.waitForFunction(() => !document.querySelector('#latest-unread').textContent);
  await screenshot('cluster-open');

  await draft(page).fill('Keep this unfinished survey draft.');
  const second = await context.newPage();
  try {
    await second.goto(chat);
    await status(second, 'Ready');
    await draft(second).fill('A new reply while the archive is open.');
    await button(second, 'Send').click();
    await eventually(async () => await page.locator('#thread').getByText('A new reply while the archive is open.', {exact: true}).count() === 1, 'The reader receives the other client’s turn');
    await status(second, 'Ready');
    await second.getByText('Fixture reply', {exact: true}).waitFor();
    await status(page, 'Ready');
    assert.ok(Math.abs((await position(first)).offset - landed.offset) < 3, 'Arrival leaves the reader at the first unread');
    assert.deepEqual(new Set(reads), new Set([firstEvent, cron, lastEvent]), 'The open does not acknowledge the newer arrival');
  } finally {
    await second.close();
    await page.bringToFront();
  }

  await showTopics();
  await button(page, 'Search topics').click();
  await page.getByRole('searchbox', {name: 'Search topics by name or recent message'}).fill('Tail bookmark');
  await page.locator('#recent-results').getByRole('button', {name: /Tail bookmark/i}).click();
  await status(page, 'Ready');
  assert.equal((await position(tail)).visible, true, 'Explicit recent-message search overrides the unread target');
  assert.equal(await draft(page).inputValue(), 'Keep this unfinished survey draft.');

  await page.goto(`${chat}/scheduled/${cron}`);
  await status(page, 'Ready');
  assert.equal((await position(scheduled)).visible, true, 'Explicit scheduled link overrides the unread target');
  assert.equal(await draft(page).inputValue(), 'Keep this unfinished survey draft.');

  await page.goto(`${origin}/#/topics`);
  await cluster.click();
  await status(page, 'Ready');
  assert.equal((await position(tail)).visible, true, 'Opening without multiple unread starts at latest');

  await page.goto(`${origin}/#/topics`);
  const filter = page.locator('#topic-filter-toggle');
  if ((await filter.getAttribute('aria-expanded')) === 'true') await filter.click();
  const fallback = await unavailable.getAttribute('data-topic-id');
  await page.goto(`${origin}/#/chat/${fallback}`);
  await status(page, 'Ready');
  await currentCount(1);
  assert.equal(reads.includes('reply:999999'), false);
  if (phone) await showTopics();
  await unavailable.click();
  await status(page, 'Ready');
  assert.equal((await position(paragraphs('Retained reply'))).visible, true, 'Missing exact identity falls back to latest');
  await eventually(() => reads.includes('reply:999999'), 'Topics selection acknowledges even an unrenderable listed event');
  await page.waitForFunction(() => !document.querySelector('#latest-unread').textContent);
  return {firstUnreadOffset: landed.offset, immutableListedSet: true, draft: 'preserved', arrivals: 'no jump', navigation: ['normal', 'recent message', 'scheduled', 'passive bookmark', 'missing identity']};
});
