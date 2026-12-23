import assert from 'node:assert/strict';
import {
  button,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('background-work', async ({page, context, screenshot}) => {
  const release = async gate => {
    const result = await context.request.post(
      `${process.env.CHANNELS_TEST_MODEL}/${gate}`
    );
    assert.equal(result.status(), 204);
  };
  const chatStatus = page.locator('#background-status');
  const comet = page.locator('#reply-comet');
  const row = name =>
    page.locator('#topic-rows button').filter({hasText: name});
  const back = button(page, 'Back to Topics');
  await createTopic(page, 'Unrelated notes');
  await createTopic(page, 'Survey notes');
  await button(page, 'Topic actions').click();
  await button(page, 'Pin topic').click();
  await draft(page).fill('Dispatch the survey');
  await button(page, 'Send').click();
  await button(page, 'Steer').waitFor();
  assert.equal(await comet.isVisible(), true);
  assert.equal(await chatStatus.textContent(), '');

  await release('release-reply');
  await status(page, 'Ready');
  await page.locator('#background-status:not(:empty)').waitFor();
  assert.equal(await chatStatus.textContent(), 'Background work running');
  assert.equal(await comet.isVisible(), false, 'Detached work is not a reply');
  await draft(page).fill('Review the next steps');
  assert.ok(await button(page, 'Send').isEnabled());
  await draft(page).fill('');

  if (await back.isVisible()) await back.click();
  assert.equal(
    await page
      .getByRole('navigation', {name: 'Topics'})
      .getByText('Background work running')
      .count(),
    0
  );
  assert.equal(
    await row('Survey notes').locator('.pin-mark:not([hidden])').count(),
    1
  );
  assert.equal(
    await row('Survey notes').locator('.running-mark').isVisible(),
    false
  );
  await row('Unrelated notes').click();
  await status(page, 'Ready');
  assert.equal(await chatStatus.textContent(), '');
  if (await back.isVisible()) await back.click();
  await row('Survey notes').click();
  await status(page, 'Ready');
  await button(page, 'Topic actions').click();
  await button(page, 'Topic settings').click();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await page.reload();
  await status(page, 'Ready');
  await page.locator('#background-status:not(:empty)').waitFor();
  assert.equal(await comet.isVisible(), false);

  await release('release');
  await eventually(
    async () => (await chatStatus.textContent()) === '',
    'A settled worker still shows in Chat'
  );

  await createTopic(page, 'Process notes');
  await button(page, 'Topic actions').click();
  await button(page, 'Pin topic').click();
  await draft(page).fill('Start the local background process');
  await button(page, 'Send').click();
  await button(page, 'Steer').waitFor();
  try {
    await release('wait-process');
    assert.equal(await comet.isVisible(), true);
    assert.equal(await chatStatus.textContent(), '');
    await release('release-tool');
    await status(page, 'Ready');
    const processChat = page.url();
    if (await back.isVisible()) await back.click();
    await row('Process notes').waitFor();
    assert.equal(
      await page
        .getByRole('navigation', {name: 'Topics'})
        .getByText('Background work running')
        .count(),
      0
    );
    assert.equal(
      await row('Process notes').locator('.running-mark').isVisible(),
      false
    );
    assert.equal(
      await row('Process notes').locator('.pin-mark').isVisible(),
      true
    );
    await screenshot('process-topics');
    await row('Unrelated notes').click();
    await status(page, 'Ready');
    assert.equal(await chatStatus.textContent(), '');
    await page.goto(processChat);
    await status(page, 'Ready');
    const processRunning = () =>
      eventually(
        async () =>
          (await chatStatus.textContent()) === 'Background work running',
        'Stock terminal process did not appear in idle Chat'
      );
    try {
      await processRunning();
    } finally {
      await screenshot('process-chat');
    }
    assert.equal(await comet.isVisible(), false);
    await button(page, 'Topic actions').click();
    await button(page, 'Topic settings').click();
    await button(page, 'Start fresh').click();
    await button(page, 'Confirm start fresh').click();
    await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
    await status(page, 'Ready');
    await processRunning();
    await context.setOffline(true);
    await status(page, 'Offline');
    assert.equal(await chatStatus.textContent(), '');
    await context.setOffline(false);
    await status(page, 'Ready');
    await processRunning();
  } finally {
    await release('release-process');
  }
  await eventually(
    async () => (await chatStatus.textContent()) === '',
    'An exited stock terminal process still shows in Chat'
  );
  await screenshot('process-exited');
});
