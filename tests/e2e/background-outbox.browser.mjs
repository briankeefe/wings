import assert from 'node:assert/strict';
import {button, draft, eventually, origin, run, status} from './browser.mjs';

await run('background-outbox', async ({page}) => {
  const phone = process.argv[2] === 'phone';
  const writes = new Set();
  const committed = new Set();
  let reads = 0;
  let release;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const {method, params} = JSON.parse(raw);
      if (method === 'topic.read') reads++;
      if (method === 'prompt.submit') {
        assert.ok(
          !writes.has(params.submission_id),
          'No submission is replayed'
        );
        writes.add(params.submission_id);
        release = () => stock.send(raw);
      } else stock.send(raw);
    });
    stock.onMessage(raw => {
      const {params} = JSON.parse(raw);
      const proof = params?.payload?.persisted_turn;
      if (
        params?.type === 'message.complete' &&
        Number.isSafeInteger(proof?.user_row_id)
      ) {
        assert.ok(
          writes.has(proof.submission_id),
          'Stock completed the exact send'
        );
        committed.add(proof.submission_id);
      }
      browser.send(raw);
    });
  });
  await page.goto(`${origin}/#/topics`);
  const open = async index => {
    if (phone && (await button(page, 'Back to Topics').isVisible()))
      await button(page, 'Back to Topics').click();
    await button(
      page,
      `Research notes ${String(index).padStart(2, '0')}`
    ).click();
    await status(page, 'Ready');
  };
  await open(1);
  for (let i = 1; i <= 12; i++) {
    await draft(page).fill(`Research fixture ${i}`);
    await button(page, 'Send').click();
    await eventually(() => release, 'Deliberate Send reached the socket');
    await open(i + 1);
    release();
    release = undefined;
    await eventually(
      () => committed.size === i,
      'Stock committed the background turn'
    );
  }
  await draft(page).fill('A new unrelated message');
  await eventually(
    () => button(page, 'Send').isEnabled(),
    'Confirmed background sends do not exhaust the outbox'
  );
  assert.equal(writes.size, 12);
  assert.equal(committed.size, 12);
  const retained = () =>
    page.evaluate(() => {
      const key = 'channels.webapp.drafts.v1';
      return JSON.parse(sessionStorage.getItem(key) ?? '[]')[2]?.length ?? 0;
    });
  await eventually(
    async () => (await retained()) === 0,
    'All 12 committed sends release their durable slots'
  );
  assert.equal(
    reads,
    0,
    'Reconciliation must not acknowledge background unread'
  );
  return {
    writes: writes.size,
    committed: committed.size,
    reads,
    retained: await retained(),
    unrelatedSendEnabled: true
  };
});
