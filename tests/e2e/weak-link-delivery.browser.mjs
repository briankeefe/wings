import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {
  button,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('weak-link-delivery', async ({page, screenshot}) => {
  const sent = 'Read the field notes';
  const followup = 'Check the trail map';
  const first = 'The first survey team checked in.';
  const reply = page
    .locator('#thread article[data-role="assistant"]')
    .filter({hasText: first});
  const comet = page.locator('#reply-comet');
  let fault,
    started,
    chunks,
    firstDelta,
    completed,
    restored,
    steers = 0;
  const held = [],
    writes = [];
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const requests = new Map();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      requests.set(frame.id, frame);
      if (frame.method === 'prompt.submit') {
        writes.push(frame.params);
        if (frame.params.text === sent) started = performance.now();
      }
      if (frame.method === 'session.steer') steers++;
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      const request = requests.get(frame.id);
      requests.delete(frame.id);
      if (
        fault &&
        frame.result?.admission_id &&
        request?.params.text === sent
      ) {
        chunks = Promise.all(
          [200, 700, 1200, 1700].map(async (ms, index) => {
            await delay(ms);
            const {status} = await fetch(
              `${process.env.CHANNELS_TEST_MODEL}/chunk/${index}`,
              {method: 'POST'}
            );
            assert.equal(status, 204);
          })
        );
      }
      const forward = () => {
        if (fault && frame.params?.type === 'message.delta')
          firstDelta ??= performance.now();
        if (fault && frame.params?.type === 'message.complete')
          completed ??= performance.now();
        browser.send(raw);
      };
      if (
        fault &&
        !restored &&
        ['session.transcript', 'prompt.receipt'].includes(request?.method)
      )
        held.push(forward);
      else if (fault) setTimeout(forward, 800);
      else forward();
    });
  });
  await createTopic(page, 'Field survey');
  await draft(page).fill('Establish the survey topic');
  await button(page, 'Send').click();
  await page
    .getByRole('article', {name: 'User', exact: true})
    .filter({hasText: 'Establish the survey topic'})
    .waitFor();
  await status(page, 'Ready');

  fault = true;
  await draft(page).fill(sent);
  await button(page, 'Send').click();
  const pending = page
    .getByRole('article', {name: 'Unconfirmed user message'})
    .filter({hasText: sent});
  await pending.waitFor();
  const outgoing = await pending.elementHandle();
  await eventually(() => firstDelta, 'Stock delivered the first delta');
  await reply.waitFor({timeout: 1250});
  const firstPaint = performance.now();
  await eventually(
    () => held.length,
    'An authenticated stock transcript read is held'
  );
  assert.equal(await reply.count(), 1);
  const mounted = await reply.elementHandle();
  assert.equal(await mounted.getAttribute('data-provisional'), '');
  await screenshot('streaming-with-held-history');
  await draft(page).fill(followup);
  await chunks;
  await eventually(() => completed, 'Stock delivered the terminal frame');
  await eventually(
    async () =>
      !(await comet.isVisible()) && (await button(page, 'Send').isEnabled()),
    'Terminal activity clears and explicit Send is ready without the held transcript'
  );
  const ready = performance.now();
  assert.equal(await reply.count(), 1);
  assert.equal(await draft(page).inputValue(), followup);
  assert.equal(steers, 0);
  await button(page, 'Send').click();
  await eventually(
    () => writes.find(frame => frame.text === followup),
    'Follow-up submitted before the held read arrived'
  );
  assert.equal(await reply.count(), 1);
  assert.equal(await mounted.evaluate(element => element.isConnected), true);
  await screenshot('follow-up-before-history');

  restored = true;
  for (const frame of held.splice(0)) frame();
  await status(page, 'Ready');
  await eventually(
    () =>
      mounted.evaluate(
        element =>
          element.isConnected && !element.hasAttribute('data-provisional')
      ),
    'Exact saved reply reuses the mounted stream row'
  );
  assert.equal(await reply.count(), 1);
  assert.equal(await outgoing.getAttribute('aria-label'), 'User');
  assert.equal(await outgoing.evaluate(element => element.isConnected), true);
  assert.equal(
    await page
      .getByRole('article', {name: 'User', exact: true})
      .filter({hasText: followup})
      .count(),
    1
  );
  assert.deepEqual(
    writes.slice(1).map(frame => frame.text),
    [sent, followup]
  );
  assert.equal(
    new Set(writes.map(frame => frame.submission_id)).size,
    writes.length
  );
  assert.equal(steers, 0);
  return Object.fromEntries(
    Object.entries({firstDelta, firstPaint, completed, ready}).map(
      ([name, time]) => [name, Math.round(time - started)]
    )
  );
});
