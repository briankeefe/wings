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

await run('background-work', async ({page, context, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  await page.addInitScript(() => {
    window.dockArrivals = {chat: 0, topics: 0};
    document.addEventListener('animationstart', event => {
      if (event.animationName === 'dock-glint')
        window.dockArrivals[
          event.target.closest('.topic-job') ? 'topics' : 'chat'
        ]++;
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
  const dock = page.locator('.background-work .dock-light');
  const animations = () =>
    dock.evaluate(el =>
      el.getAnimations({subtree: true}).map(animation => animation.playState)
    );
  const arrivals = (surface = 'chat') =>
    page.evaluate(surface => window.dockArrivals[surface], surface);
  const composerBounds = () =>
    Promise.all(
      ['#feed', '#draft', '#send'].map(id => page.locator(id).boundingBox())
    );
  const row = name =>
    page.locator('#topic-rows button').filter({hasText: name});
  const job = name => row(name).locator('.topic-job');
  const survey = row('Survey notes');
  const pins = button(page, 'Pinned');
  const topicNames = () =>
    page
      .locator('#topic-rows .topic-row:not([hidden]) .topic-name')
      .allTextContents();
  const stableTopics = () =>
    page.waitForFunction(
      () => !document.documentElement.matches(':active-view-transition')
    );
  const back = button(page, 'Back to Topics');
  await createTopic(page, 'Unrelated notes');
  if (phone) await back.click();
  await row('Unrelated notes').waitFor();
  assert.equal(await pins.isVisible(), false, 'No pins, no disclosure');
  await createTopic(page, 'Survey notes');
  await button(page, 'Topic actions').click();
  await button(page, 'Pin topic').click();
  await draft(page).fill('Dispatch the survey');
  await button(page, 'Send').click();
  await button(page, 'Steer').waitFor();
  assert.equal(await comet.isVisible(), true);
  assert.equal(await chatStatus.textContent(), '');
  if (phone) await back.click();
  else assert.equal(await job('Survey notes').isVisible(), false);

  await release('release-reply');
  await job('Survey notes').waitFor();
  await eventually(
    async () => (await arrivals('topics')) === 2,
    'Both planes glint once when detached work arrives in visible Topics'
  );
  if (phone) await survey.click();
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
  await job('Survey notes').waitFor();
  await page
    .getByRole('button', {
      name: /^Survey notes.*Background work running.*Pinned/
    })
    .waitFor();
  const surveyJob = await job('Survey notes').boundingBox();
  assert.equal(await job('Unrelated notes').isVisible(), false);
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
            getComputedStyle(
              document.querySelector(`.background-work .dock-${plane}-glint`)
            ).opacity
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
    const processRow = row('Process notes');
    const processJob = job('Process notes');
    await processJob.waitFor();
    await stableTopics();
    assert.deepEqual((await topicNames()).slice(0, 3), [
      'Process notes',
      'Survey notes',
      'Unrelated notes'
    ]);
    assert.equal((await processJob.boundingBox()).x, surveyJob.x);
    assert.equal(
      await row('Process notes').locator('.running-mark').isVisible(),
      false
    );
    assert.match(
      await processRow.ariaSnapshot(),
      /Background work running Pinned/
    );
    await screenshot('process-topics');
    if (phone) await processRow.click();
    await status(page, 'Ready');
    await draft(page).fill('Leave a process update unread');
    await button(page, 'Send').click();
    await button(page, 'Steer').waitFor();
    await draft(page).fill('Keep this unsent process note');
    if (phone) await back.click();
    else await page.goto(`${origin}/#/topics`);
    await row('Unrelated notes').waitFor();
    await release('release-update');
    const unread = processRow.locator('.unread-mark');
    await unread.waitFor();
    await processJob.waitFor();
    await processRow.locator('.draft-mark').waitFor();
    assert.match(
      await processRow.ariaSnapshot(),
      /Background work running 1 unread Pinned/
    );
    await stableTopics();
    await screenshot('process-unread-draft');
    await pins.press('Space');
    await processRow.waitFor({state: 'hidden'});
    await row('Unrelated notes').waitFor();
    await screenshot('collapsed');
    await page.reload();
    await row('Unrelated notes').waitFor();
    assert.equal(await pins.getAttribute('aria-expanded'), 'false');
    assert.equal(await processRow.isVisible(), false);
    await pins.press('Enter');
    await unread.waitFor();
    await processJob.waitFor();
    assert.equal(
      await processJob.evaluate(el => el.getAnimations({subtree: true}).length),
      0
    );
    assert.equal(
      await arrivals('topics'),
      0,
      'Reopening a confirmed row keeps it still'
    );
    const beforeReentry = await arrivals();
    await processRow.click();
    assert.equal(page.url(), processChat);
    await status(page, 'Ready');
    const processRunning = () =>
      eventually(
        async () =>
          (await chatStatus.textContent()) === 'Background work running',
        'Stock terminal process did not appear in idle Chat'
      );
    await processRunning();
    assert.equal(
      await draft(page).inputValue(),
      'Keep this unsent process note'
    );
    if (!phone) {
      await pins.press('Space');
      await draft(page).press('Escape');
      const focused = locator =>
        locator.evaluate(el => el === document.activeElement);
      assert.equal(await focused(pins), true);
      assert.equal(await pins.getAttribute('aria-expanded'), 'false');
      await page.keyboard.press('Escape');
      assert.equal(await focused(draft(page)), true);
      await pins.press('Enter');
    }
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
    const rowGlints = await arrivals('topics');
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
    assert.equal(await arrivals('topics'), rowGlints);
    await draft(page).fill('');
    await button(page, 'Topic actions').click();
    await button(page, 'Topic settings').click();
    await button(page, 'Start fresh').click();
    await button(page, 'Confirm start fresh').click();
    await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
    await status(page, 'Ready');
    await processRunning();
    if (phone) await back.click();
    await processJob.waitFor();
    await context.setOffline(true);
    await status(page, 'Offline');
    assert.equal(await chatStatus.textContent(), '');
    await dock.waitFor({state: 'hidden'});
    await processJob.waitFor({state: 'hidden'});
    await page.emulateMedia({forcedColors: 'active'});
    await context.setOffline(false);
    if (!phone) await status(page, 'Ready');
    await processJob.waitFor();
    assert.deepEqual(
      await processJob.evaluate(el => el.getAnimations({subtree: true}).length),
      0,
      'Forced colors keeps the Topics mark static'
    );
    if (phone) await processRow.click();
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
    if (phone) await back.click();
    await stableTopics();
    await screenshot('parchment-topics');
    if (phone) {
      await processRow.click();
      await status(page, 'Ready');
    }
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
  if (phone) await back.click();
  await job('Process notes').waitFor({state: 'hidden'});
  await survey.click();
  await status(page, 'Ready');
  await button(page, 'Topic actions').click();
  await button(page, 'Unpin topic').click();
  if (phone) await back.click();
  await pins.waitFor({state: 'hidden'});
  await survey.waitFor();
  return {
    pinned: 'ordered; collapsed over reload; unread, draft and job preserved',
    background:
      'real stock delegate and terminal; fixed column; one glint; no stale work',
    composer:
      'unchanged geometry, Send, Start fresh, reduced motion and forced colors'
  };
});
