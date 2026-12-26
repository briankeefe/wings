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
  await page.addInitScript(() => {
    window.dockArrivals = 0;
    document.addEventListener('animationstart', event => {
      if (event.animationName === 'dock-glint') window.dockArrivals++;
    });
  });
  let listings = 0;
  page.on('websocket', socket => {
    socket.on('framereceived', ({payload}) => {
      if (typeof payload === 'string' && JSON.parse(payload).result?.topics)
        listings++;
    });
  });
  const release = async gate => {
    const result = await context.request.post(
      `${process.env.CHANNELS_TEST_MODEL}/${gate}`
    );
    assert.equal(result.status(), 204);
  };
  const chatStatus = page.locator('#background-status');
  const comet = page.locator('#reply-comet');
  const dock = page.locator('.dock-light');
  const animations = () =>
    dock.evaluate(el =>
      el.getAnimations({subtree: true}).map(animation => animation.playState)
    );
  const arrivals = () => page.evaluate(() => window.dockArrivals);
  const composerBounds = () =>
    Promise.all(
      ['#feed', '#draft', '#send'].map(id => page.locator(id).boundingBox())
    );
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
  assert.equal(
    await chatStatus.ariaSnapshot(),
    '- status: Background work running'
  );
  assert.equal(await comet.isVisible(), false, 'Detached work is not a reply');
  await draft(page).fill('Review the next steps');
  assert.ok(await button(page, 'Send').isEnabled());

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
  await dock.waitFor({state: 'hidden'});
  await page.emulateMedia({reducedMotion: 'reduce'});
  if (await back.isVisible()) await back.click();
  await row('Survey notes').click();
  await status(page, 'Ready');
  await dock.waitFor();
  assert.deepEqual(await animations(), [], 'No glint with reduced motion');
  assert.equal(await draft(page).inputValue(), 'Review the next steps');
  await draft(page).fill('');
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

  await page.emulateMedia({reducedMotion: 'no-preference'});
  await createTopic(page, 'Process notes');
  await button(page, 'Topic actions').click();
  await button(page, 'Pin topic').click();
  await draft(page).fill('Start the local background process');
  await button(page, 'Send').click();
  await button(page, 'Steer').waitFor();
  let beforeExit;
  try {
    await release('wait-process');
    assert.equal(await comet.isVisible(), true);
    assert.equal(await chatStatus.textContent(), '');
    const beforeArrival = await composerBounds();
    const glint = front =>
      page.waitForFunction(front => {
        const opacity = plane =>
          Number(
            getComputedStyle(document.querySelector(`.dock-${plane}-glint`))
              .opacity
          );
        const rear = opacity('rear');
        const leading = opacity('front');
        return front ? leading > 0.6 && leading > rear : rear > 0.6 && !leading;
      }, front);
    const rearGlint = glint(false);
    await release('release-tool');
    await rearGlint;
    await screenshot('rear-glint');
    await glint(true);
    await screenshot('front-glint');
    await status(page, 'Ready');
    assert.deepEqual(await composerBounds(), beforeArrival);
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
    const beforeReentry = await arrivals();
    await page.goto(processChat);
    await status(page, 'Ready');
    const processRunning = () =>
      eventually(
        async () =>
          (await chatStatus.textContent()) === 'Background work running',
        'Stock terminal process did not appear in idle Chat'
      );
    await processRunning();
    await eventually(
      async () =>
        (await animations()).join(',') === 'finished,finished' &&
        (await arrivals()) === beforeReentry + 2,
      'Both glints finish after one pass on reentry'
    );
    await screenshot('process-chat');
    const settledArrivals = await arrivals();
    assert.equal(await comet.isVisible(), false);
    const beforeRefresh = listings;
    await button(page, 'Topic actions').click();
    await button(page, 'Unpin topic').click();
    await eventually(() => listings > beforeRefresh, 'Roster refreshed');
    await draft(page).fill('Next process note');
    await eventually(
      () => button(page, 'Send').isEnabled(),
      'Send stays available while detached work continues'
    );
    assert.deepEqual(await animations(), ['finished', 'finished']);
    assert.equal(await arrivals(), settledArrivals);
    await draft(page).fill('');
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
    await dock.waitFor({state: 'hidden'});
    await page.emulateMedia({forcedColors: 'active'});
    await context.setOffline(false);
    await status(page, 'Ready');
    await processRunning();
    await dock.waitFor();
    assert.deepEqual(await animations(), [], 'No glint with forced colors');
    await screenshot('forced-colors');
    await page.emulateMedia({forcedColors: 'none'});
    if (await back.isVisible()) await back.click();
    await button(page, 'App settings').click();
    await page.getByRole('radio', {name: 'Parchment', exact: true}).check();
    await page.locator('#app-back').click();
    if (!(await dock.isVisible())) await row('Process notes').click();
    await processRunning();
    assert.equal(
      await page.locator('html').getAttribute('data-palette'),
      'parchment'
    );
    await screenshot('parchment');
    beforeExit = await composerBounds();
  } finally {
    await release('release-process');
  }
  await eventually(
    async () => (await chatStatus.textContent()) === '',
    'An exited stock terminal process still shows in Chat'
  );
  await dock.waitFor({state: 'hidden'});
  assert.deepEqual(await composerBounds(), beforeExit);
  await screenshot('process-exited');
});
