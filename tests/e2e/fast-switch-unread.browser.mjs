import assert from 'node:assert/strict';
import {
  button,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('fast-switch-unread', async ({page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const row = name =>
    page.getByRole('button', {name: new RegExp(`^${name}\\b`)});
  const open = async name => {
    if (phone) await button(page, 'Back to Topics').click();
    await row(name).click();
    await status(page, 'Ready');
  };
  const rpc = async path => {
    const result = await fetch(`${process.env.CHANNELS_TEST_MODEL}/${path}`, {
      method: 'POST'
    });
    assert.ok(result.ok, path);
    return result.status === 204 ? undefined : result.json();
  };
  let holdAck, sendId, session, releaseAck;
  const reads = [];
  const prefetches = [];
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'prompt.submit') {
        sendId = frame.id;
        session = frame.params.session_id;
      }
      if (frame.method === 'topic.read') reads.push(frame.params.event);
      if (frame.method === 'session.transcript')
        prefetches.push(frame.params.session_id);
      stock.send(raw);
    });
    stock.onMessage(raw => {
      if (holdAck && JSON.parse(raw).id === sendId) {
        holdAck = false;
        releaseAck = () => browser.send(raw);
      } else browser.send(raw);
    });
  });
  await createTopic(page, 'Other topic');
  await createTopic(page, 'Survey');
  const badge = row('Survey').locator('.unread-mark');
  const reply = page.getByText('The survey reply is ready.', {exact: true});
  let prior = [];
  const settle = async count => {
    await rpc('release-reply');
    let events;
    await eventually(async () => {
      events = await rpc('project');
      return events.length === count;
    }, 'The real Matrix projector finds the saved stock reply');
    return events;
  };
  for (const timing of ['before-ack', 'after-ack']) {
    holdAck = timing === 'before-ack';
    await draft(page).fill(`Prepare the survey (${timing}).`);
    await button(page, 'Send').click();
    if (timing === 'before-ack')
      await eventually(
        () => Boolean(releaseAck),
        'Stock sent a held acknowledgement'
      );
    else await status(page, 'Receiving reply');
    await open('Other topic');
    releaseAck?.();
    releaseAck = undefined;
    if (phone) await button(page, 'Back to Topics').click();
    assert.equal(await reply.count(), 0);
    assert.equal(await badge.isVisible(), false);
    const projected = () => prefetches.filter(id => id === session).length;
    const transcriptRequests = projected();
    const events = await settle(prior.length + 1);
    assert.equal(await badge.isVisible(), false, 'Saved but not yet published');
    await screenshot(`${timing}-before-publish`);
    assert.deepEqual(await rpc('publish'), events);
    await badge.waitFor();
    assert.equal(await badge.locator('.unread-count').innerText(), '1');
    assert.deepEqual(reads, prior);
    await eventually(
      () => projected() > transcriptRequests,
      'Unread background history was prefetched'
    );
    assert.equal(await badge.locator('.unread-count').innerText(), '1');
    assert.deepEqual(reads, prior);
    await screenshot(`${timing}-after-publish`);
    await row('Survey').click();
    await status(page, 'Ready');
    await reply.first().waitFor();
    prior = events.reverse();
    await eventually(
      () => reads.length === prior.length,
      'Opening the exact saved reply produced one read'
    );
    assert.deepEqual(reads, prior);
    await rpc('publish');
    if (phone) await button(page, 'Back to Topics').click();
    await badge.waitFor({state: 'hidden'});
    if (phone) await row('Survey').click();
    await status(page, 'Ready');
  }
  const feed = page.locator('#feed');
  const send = async text => {
    await draft(page).fill(text);
    await button(page, 'Send').click();
    await status(page, 'Receiving reply');
  };
  const long = 'A long survey question.\n'.repeat(60);
  for (const location of ['below', 'search', 'files', 'menu', 'above']) {
    await send(
      location === 'below' ? long : `Prepare the survey (${location}).`
    );
    if (location === 'below') await feed.evaluate(el => (el.scrollTop = 0));
    const events = await settle(prior.length + 1);
    await status(page, 'Ready');
    await eventually(
      async () => (await reply.count()) === events.length,
      'The saved reply is mounted before publication'
    );
    if (location === 'above') {
      // This last send will finish while Wings is closed.
      await send(long);
      await feed.evaluate(el => (el.scrollTop = el.scrollHeight));
    }
    const bounds = await reply.last().boundingBox();
    const viewport = await feed.boundingBox();
    if (location === 'below')
      assert.ok(bounds.y > viewport.y + viewport.height);
    if (location === 'above') assert.ok(bounds.y + bounds.height < viewport.y);
    if (location === 'search') {
      assert.ok(
        bounds.y >= viewport.y && bounds.y < viewport.y + viewport.height
      );
      await button(page, 'Search').click();
      await feed.waitFor({state: 'hidden'});
    } else if (location === 'files') {
      if (phone) await button(page, 'Topic actions').click();
      await button(page, 'Files').click();
      await page.locator('#workspace').waitFor();
    } else if (location === 'menu') {
      await button(page, 'Topic actions').click();
      await button(page, 'Topic settings').waitFor();
    }
    assert.deepEqual(await rpc('publish'), events);
    await page.locator('#latest-unread', {hasText: '1 unread'}).waitFor({
      state: 'attached'
    });
    await status(page, location === 'above' ? 'Receiving reply' : 'Ready');
    await page.evaluate(
      () =>
        new Promise(done =>
          requestAnimationFrame(() => requestAnimationFrame(done))
        )
    );
    assert.deepEqual(reads, prior, `No read while ${location}`);
    await screenshot(`unread-${location}`);
    if (location === 'below')
      await button(page, 'Jump to latest 1 unread').click();
    else if (location === 'search') await button(page, 'Back to chat').click();
    else if (location === 'files' || location === 'menu')
      await page.keyboard.press('Escape');
    else
      await reply.last().evaluate(row => row.scrollIntoView({block: 'center'}));
    prior = events.reverse();
    await eventually(
      () => reads.length === prior.length,
      `One read after revealing the reply (${location})`
    );
    await page.waitForFunction(
      () => !document.querySelector('#latest-unread').textContent
    );
    assert.deepEqual(reads, prior);
  }
  await page.goto('about:blank');
  const events = await settle(prior.length + 1);
  assert.deepEqual(await rpc('publish'), events);
  await page.goto(`${origin}/#/topics`);
  await badge.waitFor();
  assert.equal(await badge.locator('.unread-count').innerText(), '1');
  assert.deepEqual(reads, prior);
  return [
    'before and after acknowledgement: switch, settle, project, prefetch, and exact read',
    'exact foreground read after jumping down, closing Search or scrolling up',
    'unread persists when Wings is closed before the saved reply'
  ];
});
