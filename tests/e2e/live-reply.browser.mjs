import assert from 'node:assert/strict';
import {
  button,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('live-reply', async ({context, page, screenshot}) => {
  const reply = page.locator('[data-provisional]');
  const feed = page.locator('#feed');
  const comet = page.locator('#reply-comet');
  const first = 'The first survey team checked in. 🧭';
  const second = 'The second team confirmed the ridge is clear.';
  const third = 'Both teams are heading back to camp.';
  const topic = name =>
    page.getByRole('button', {name: new RegExp(`^${name}\\b`)});
  const assistant = text =>
    feed.locator('[data-role="assistant"]').filter({hasText: text});
  const send = async text => {
    await draft(page).fill(text);
    await button(page, 'Send').click();
  };
  const release = async index => {
    const response = await fetch(
      `${process.env.CHANNELS_TEST_MODEL}/chunk/${index}`,
      {method: 'POST'}
    );
    assert.equal(response.status, 204);
  };
  const previewHas = text => reply.filter({hasText: text}).waitFor();
  const desktop = process.argv[2] === 'desktop';
  const open = async name => {
    if (!desktop) await button(page, 'Back to Topics').click();
    await topic(name).click();
  };
  let socket, forwardStop;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      if (JSON.parse(raw).method === 'session.interrupt') {
        forwardStop = () => stock.send(raw);
        return;
      }
      stock.send(raw);
    });
    socket = () => stock.close({code: 1001, reason: 'Test reconnect'});
  });
  await createTopic(page, 'Other topic');
  await createTopic(page, 'Survey');
  assert.equal(await comet.isVisible(), false);
  await send('Read the live field notes');
  await comet.waitFor();
  await status(page, 'Receiving reply');
  assert.equal(await reply.count(), 0);
  await release(0);
  await previewHas(first);
  assert.equal(await comet.isVisible(), true, 'Live text keeps the comet');
  assert.equal(await assistant(second).count(), 0);
  assert.equal(await reply.locator('strong').innerText(), 'Field notes');
  assert.equal(await reply.getByRole('button').count(), 0);
  await screenshot('first-held-chunk');

  await context.setOffline(true);
  await socket();
  await status(page, 'Offline. Reconnecting when back online…');
  assert.equal(await comet.isVisible(), false);
  assert.equal(await assistant(first).count(), 1);
  await release(1);
  await context.setOffline(false);
  await previewHas(second);
  await status(page, 'Receiving reply');
  assert.equal(await comet.isVisible(), true, 'Stock reconfirms the reply');
  assert.equal((await reply.innerText()).split(first).length, 2);
  assert.equal(await assistant(third).count(), 0);
  await open('Other topic');
  await status(page, 'Ready');
  assert.equal(await comet.isVisible(), false, 'An idle topic has no comet');
  await release(2);
  assert.equal(await assistant(first).count(), 0);
  await open('Survey');
  await previewHas(third);
  assert.equal(await comet.isVisible(), true);
  assert.equal(await assistant(first).count(), 1);
  await screenshot('third-held-chunk');
  await release(3);
  await reply.waitFor({state: 'detached'});
  await assistant(third).waitFor();
  assert.equal(await assistant(first).count(), 1);
  await status(page, 'Ready');
  assert.equal(await comet.isVisible(), false);
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await assistant(third).count(), 1);
  await screenshot('settled');

  await send('Seed reading history');
  await assistant('Reading history.').waitFor();
  await status(page, 'Ready');
  await send('Read the safety field notes');
  await comet.waitFor();
  await release(0);
  await previewHas(first);
  assert.doesNotMatch(await reply.innerText(), /\bME$/);
  const outgoing = feed
    .locator('[data-role="user"]')
    .filter({hasText: 'Read the safety field notes'});
  await eventually(async () => {
    const [message, region] = await Promise.all([
      outgoing.boundingBox(),
      feed.boundingBox()
    ]);
    return message && region && Math.abs(message.y - region.y - 8) <= 1;
  }, 'The streamed reply preserves the 8 px sent-message inset');
  await release(1);
  await previewHas('The safety check passed.');
  assert.doesNotMatch(await reply.innerText(), /\/private\/|::pre|DIA:/);
  await feed.evaluate(node => {
    node.scrollTop = 60;
  });
  const position = await feed.evaluate(node => node.scrollTop);
  await release(2);
  await previewHas('A longer reading-position fixture.');
  assert.equal(await feed.evaluate(node => node.scrollTop), position);
  assert.doesNotMatch(await reply.innerText(), /\/private\/|::pre|DIA:/);
  assert.match(
    await reply.innerText(),
    /<img src=x onerror=alert\(1\)>.*Remote/
  );
  assert.equal(await reply.locator('img, video, iframe').count(), 0);
  await button(page, 'Topic actions').click();
  await button(page, 'Stop').click();
  await status(page, 'Stopping…');
  assert.equal(
    await comet.isVisible(),
    false,
    'A pending Stop hides the comet'
  );
  (await eventually(() => forwardStop, 'Stop reached the stock socket'))();
  await release(3);
  await reply.waitFor({state: 'detached'});
  await status(page, 'Ready');
  assert.equal(await comet.isVisible(), false);
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await reply.count(), 0);

  return [
    'real held chunks and continuous reply comet',
    'replay without duplicate text',
    'topic isolation and saved row on reload',
    'sent anchor and manual position',
    'inert Markdown and split directives',
    'Stop settles the provisional row'
  ];
});
