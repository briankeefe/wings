import assert from 'node:assert/strict';
import {button, createTopic, draft, eventually, run} from './browser.mjs';

await run('clarification', async ({page, screenshot}) => {
  let answers = 0,
    sends = 0,
    steers = 0,
    refused = 0,
    stale = 0;
  let first;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'prompt.submit') sends++;
      if (frame.method === 'session.steer') steers++;
      if (frame.method === 'clarify.respond') {
        answers++;
        if (!first) {
          first = frame;
          for (const [key, value] of Object.entries({
            topic_id: 'topic-' + 'f'.repeat(32),
            session_id: 'local-' + 'f'.repeat(64),
            expected_target: 'local-' + 'f'.repeat(64),
            execution_generation: frame.params.execution_generation + 1,
            extra: true
          })) {
            stock.send(
              JSON.stringify({
                ...frame,
                id: `invalid-${key}`,
                params: {...frame.params, [key]: value}
              })
            );
          }
        } else if (answers === 2) {
          stock.send(JSON.stringify({...first, id: 'stale'}));
        }
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      // Lose the first acknowledgement. Reattach to the next waiter, never
      // retry the answer or apply the old response to the next question.
      if (first && frame.id === first.id) return browser.close();
      if (frame.id?.startsWith('invalid-')) {
        if (frame.error) refused++;
        return;
      }
      if (frame.id === 'stale') {
        if (frame.result?.status === 'already_resolved') stale++;
        return;
      }
      browser.send(raw);
    });
  });
  await createTopic(page, 'Selections');
  const message = draft(page);
  const answer = button(page, 'Answer');
  const large = page.getByRole('radio', {name: 'Large'});
  async function ask() {
    await message.fill('Choose options');
    await button(page, 'Send').click();
    await large.waitFor();
  }
  await ask();
  assert.ok(await answer.isDisabled());
  await large.press('Space');
  await answer.press('Enter');
  const red = page.getByRole('checkbox', {name: 'Red'});
  await red.waitFor();
  await page.goto(new URL('#/topics', page.url()).href);
  await answer.waitFor({state: 'hidden'});
  await page.goBack();
  await red.waitFor();
  await page.reload();
  await red.check();
  await page.getByRole('checkbox', {name: 'Blue'}).check();
  await message.fill('Unsent draft');
  assert.ok(await button(page, 'Steer').isEnabled());
  await screenshot('pending');
  await answer.click();
  const text = page.getByRole('textbox', {name: 'Your answer'});
  await text.fill('Ready');
  await text.press('Enter');
  await button(page, 'Send').waitFor();
  await eventually(
    async () =>
      (await page
        .locator('#thread')
        .getByText('Selections received.', {exact: true})
        .count()) === 1,
    'Expected one settled reply with all three answers'
  );
  assert.equal(await message.inputValue(), 'Unsent draft');
  assert.equal(await answer.count(), 0);
  assert.deepEqual(
    {answers, sends, steers, refused, stale},
    {answers: 3, sends: 1, steers: 0, refused: 5, stale: 1}
  );
  await ask();
  await eventually(
    () => large.isHidden(),
    'Expired question remained visible',
    18000
  );
  await ask();
  await button(page, 'Topic actions').click();
  await button(page, 'Stop').click();
  await large.waitFor({state: 'hidden'});
  await page.reload();
  await button(page, 'Send').waitFor();
  assert.equal(await answer.count(), 0);
  assert.equal(answers, 3);
  return {answers, refused, stale};
});
