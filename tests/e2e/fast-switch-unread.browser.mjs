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
  await draft(page).fill('Prepare the survey while Wings is closed.');
  await button(page, 'Send').click();
  await status(page, 'Receiving reply');
  await page.goto('about:blank');
  const events = await settle(prior.length + 1);
  assert.deepEqual(await rpc('publish'), events);
  await page.goto(`${origin}/#/topics`);
  await badge.waitFor();
  assert.equal(await badge.locator('.unread-count').innerText(), '1');
  assert.deepEqual(reads, prior);
  return [
    'before and after acknowledgement: switch, settle, project, prefetch, and exact read',
    'unread persists when Wings is closed before the saved reply'
  ];
});
