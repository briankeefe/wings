import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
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
  const baseline = process.env.CHANNELS_UNREAD_BASELINE === '1';
  const timingEvidence = [];
  const row = name =>
    page.getByRole('button', {name: new RegExp(`^${name}\\b`)});
  const open = async name => {
    if (phone) await button(page, 'Back to Topics').click();
    await row(name).click();
    await status(page, 'Ready');
  };
  let modelCase = 0;
  const prepare = text => draft(page).fill(`Survey fixture ${++modelCase}\n${text}`);
  const rpc = async path => {
    const result = await fetch(`${process.env.CHANNELS_TEST_MODEL}/${path}`, {
      method: 'POST',
      body: path === 'release-reply' ? String(modelCase) : undefined
    });
    assert.ok(result.ok, path);
    if (path === 'publish') holdUnread = false;
    return result.status === 204 ? undefined : result.json();
  };
  let holdAck, sendId, session, releaseAck, listedUnread;
  let holdUnread = false;
  let holdHistory = false;
  const heldHistory = [];
  const completed = new Map();
  const reads = [];
  const unlistedReads = [];
  const prefetches = [];
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'prompt.submit') {
        sendId = frame.id;
        session = frame.params.session_id;
      }
      if (frame.method === 'topic.read') {
        const {event} = frame.params;
        reads.push(event);
        if (event !== listedUnread) unlistedReads.push(event);
      }
      if (frame.method === 'session.transcript') {
        prefetches.push(frame.params.session_id);
        if (holdHistory && frame.params.session_id === session) {
          heldHistory.push(() => stock.send(raw));
          return;
        }
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      const survey = frame.result?.topics?.find(
        topic => topic.title === 'Survey'
      );
      if (frame.params?.type === 'message.complete') {
        completed.set(frame.params.session_id, {
          at: Date.now(),
          final: frame.params.payload?.persisted_turn?.final_assistant_row_id
        });
      }
      if (survey) {
        if (holdUnread) {
          survey.unread = null;
          survey.unread_count = 0;
          survey.unread_events = [];
          raw = JSON.stringify(frame);
        }
        listedUnread = survey.unread;
      }
      if (holdAck && frame.id === sendId) {
        holdAck = false;
        releaseAck = () => browser.send(raw);
      } else browser.send(raw);
    });
  });
  await createTopic(page, 'Other topic');
  await createTopic(page, 'Survey');
  const badge = row('Survey').locator('.unread-mark');
  const comet = row('Survey').locator('.running-mark');
  const unreadSurvey = button(page, 'Survey 1 unread');
  const replyText = page.getByText('The survey reply is ready.', {exact: true});
  const reply = page.locator('#thread').locator(replyText);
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
    await prepare(`Prepare the survey (${timing}).`);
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
    await comet.waitFor();
    completed.delete(session);
    const idle = comet.waitFor({state: 'hidden'}).then(() => Date.now());
    const painted = badge.waitFor().then(() => Date.now());
    void painted.catch(() => {});
    const events = await settle(prior.length + 1);
    const saved = Date.now();
    const cometOff = await idle;
    const terminal = completed.get(session);
    assert.equal(`reply:${terminal?.final}`, events[0], 'Stock terminal names the readable row');
    if (baseline) {
      await delay(2000);
      assert.equal(await badge.isVisible(), false, 'Readable but still not published');
      await screenshot(`${timing}-before-publish`);
      assert.deepEqual(await rpc('publish'), events);
    }
    const paintedAt = await painted;
    timingEvidence.push({
      scenario: timing,
      terminalToCometOffMs: cometOff - terminal.at,
      terminalToBubbleMs: paintedAt - terminal.at,
      savedProjectionProbeToBubbleMs: paintedAt - saved
    });
    if (!baseline) {
      assert.ok(paintedAt - terminal.at < 1000, 'Live badge precedes the deferred projection');
      assert.deepEqual(await rpc('publish'), events);
    }
    await unreadSurvey.waitFor();
    assert.deepEqual(reads, prior);
    await eventually(
      () => projected() > transcriptRequests,
      'Unread background history was prefetched'
    );
    assert.equal(await unreadSurvey.isVisible(), true);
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
  if (baseline) return timingEvidence;
  const feed = page.locator('#feed');
  const assistants = page.locator('#thread article').filter({has: replyText});
  const twoFrames = () =>
    page.evaluate(
      () =>
        new Promise(done =>
          requestAnimationFrame(() => requestAnimationFrame(done))
        )
    );
  const position = async message => {
    const [bounds, viewport] = await Promise.all([
      message.boundingBox(),
      feed.boundingBox()
    ]);
    if (!bounds || !viewport) return;
    if (bounds.y >= viewport.y + viewport.height) return 'below';
    if (bounds.y + bounds.height <= viewport.y) return 'above';
    return 'in view';
  };
  const send = async text => {
    await prepare(text);
    await button(page, 'Send').click();
    await status(page, 'Receiving reply');
  };
  const long = 'A long survey question.\n'.repeat(60);

  const flashes = await page.evaluateHandle(() => {
    const badges = [...document.querySelectorAll('#topic-rows .unread-mark')];
    const latest = document.querySelector('#latest-unread');
    const state = {shown: false};
    state.observer = new MutationObserver(records => {
      state.shown ||= records.some(({target, oldValue, addedNodes}) =>
        target === latest
          ? [...addedNodes].some(node => node.textContent.trim())
          : !target.hidden || oldValue === null
      );
    });
    for (const badge of badges)
      state.observer.observe(badge, {
        attributeOldValue: true,
        attributeFilter: ['hidden']
      });
    state.observer.observe(latest, {childList: true});
    return state;
  });
  const seeSavedReply = async ({scroll = false} = {}) => {
    const message = assistants.nth(prior.length);
    await message.locator('.message-actions').waitFor({state: 'attached'});
    await status(page, 'Ready');
    if (scroll) await feed.evaluate(el => (el.scrollTop = el.scrollHeight));
    await eventually(
      async () => (await position(message)) === 'in view',
      'The exact saved reply is in the foreground chat viewport'
    );
    assert.ok(
      await page.evaluate(() => !document.hidden && document.hasFocus())
    );
    await twoFrames();
    return message;
  };
  const publishSeen = async (events, scenario) => {
    assert.deepEqual(reads, prior, `${scenario}: no read before publication`);
    assert.deepEqual(await rpc('publish'), events);
    prior = events.reverse();
    await eventually(
      () => reads.length === prior.length && !listedUnread,
      `${scenario}: the listed event was acknowledged without revisiting it`
    );
    await twoFrames();
    assert.deepEqual(reads, prior);
    assert.deepEqual(unlistedReads, []);
    assert.equal(
      await flashes.evaluate(state => state.shown),
      false,
      `${scenario}: no unread indicator appeared`
    );
  };

  await send('Prepare the survey while I am watching.');
  const foreground = await settle(prior.length + 1);
  await seeSavedReply();
  prior = foreground.reverse();
  await eventually(
    () => reads.length === prior.length && !listedUnread,
    'The live, visible reply is acknowledged'
  );
  assert.deepEqual(reads, prior);
  assert.equal(
    await flashes.evaluate(state => state.shown),
    false,
    'A reply shown in foreground never flashes the unread indicator'
  );

  holdUnread = true;
  await send('Prepare the survey before a long follow-up.');
  const beforeFollowup = await settle(prior.length + 1);
  const seen = await seeSavedReply();
  await send(long);
  await eventually(
    async () => (await position(seen)) === 'above',
    'The long follow-up moves the seen reply above the viewport'
  );
  await screenshot('seen-before-followup-late-publication');
  await publishSeen(beforeFollowup, 'Late projection during a follow-up');
  await status(page, 'Receiving reply');
  assert.equal(await position(seen), 'above');
  await screenshot('seen-followup-after-publication');

  holdUnread = true;
  const beforeSwitch = await settle(prior.length + 1);
  await seeSavedReply({scroll: true});
  await open('Other topic');
  assert.equal(await reply.count(), 0);
  await publishSeen(beforeSwitch, 'Late projection after switching topics');
  await flashes.evaluate(state => state.observer.disconnect());
  await flashes.dispose();
  await open('Survey');

  await send('Prepare a survey while history stalls.');
  holdHistory = true;
  const delayed = await settle(prior.length + 1);
  await eventually(
    () => listedUnread === delayed[0] && heldHistory.length,
    'The unread event arrived while the transcript was still blocked'
  );
  const available = Date.now();
  await page.locator('#latest-unread', {hasText: '1 unread'}).waitFor({
    state: 'attached'
  });
  const blockedTranscriptToBubbleMs = Date.now() - available;
  assert.ok(blockedTranscriptToBubbleMs < 2000, 'Foreground deferral is bounded');
  assert.deepEqual(reads, prior, 'No exact read while verification is blocked');
  await feed.evaluate(el => (el.scrollTop = 0));
  holdHistory = false;
  for (const release of heldHistory.splice(0)) release();
  await status(page, 'Ready');
  await button(page, 'Jump to latest 1 unread').click();
  prior = delayed.reverse();
  await eventually(
    () => reads.length === prior.length && !listedUnread,
    'Revealing the held reply acknowledges its exact row'
  );
  assert.deepEqual(reads, prior);
  for (const location of ['below', 'search', 'files', 'menu', 'above']) {
    holdUnread = true;
    const offscreen = location === 'below' || location === 'above';
    await send(
      `Prepare the survey (${location}).${offscreen ? `\n${long}` : ''}`
    );
    // Keep the new reply unseen from its first render, not only at publication.
    if (offscreen) {
      await feed.evaluate(el => (el.scrollTop = 0));
      await twoFrames();
    } else if (location === 'search') {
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
    const events = await settle(prior.length + 1);
    await status(page, 'Ready');
    await eventually(
      async () => (await reply.count()) === events.length,
      'The saved reply is mounted before publication'
    );
    const unseen = assistants.nth(prior.length);
    // The fixture reuses reply text, so a remembered older row cannot excuse this one.
    if (offscreen) assert.equal(await position(unseen), 'below');
    if (location === 'above') {
      // This last send will finish while Wings is closed.
      await send(long);
      await feed.evaluate(el => (el.scrollTop = el.scrollHeight));
      assert.equal(await position(unseen), 'above');
    }
    if (location === 'menu' || (location === 'files' && !phone))
      assert.equal(await position(unseen), 'in view');
    assert.deepEqual(await rpc('publish'), events);
    await page.locator('#latest-unread', {hasText: '1 unread'}).waitFor({
      state: 'attached'
    });
    await status(page, location === 'above' ? 'Receiving reply' : 'Ready');
    await twoFrames();
    assert.deepEqual(reads, prior, `No read while ${location}`);
    await screenshot(`unread-${location}`);
    if (location === 'below')
      await button(page, 'Jump to latest 1 unread').click();
    else if (location === 'search') await button(page, 'Back to chat').click();
    else if (location === 'files' || location === 'menu')
      await page.keyboard.press('Escape');
    else
      await unseen.evaluate(row => row.scrollIntoView({block: 'center'}));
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
  await unreadSurvey.waitFor();
  assert.deepEqual(reads, prior);
  assert.deepEqual(unlistedReads, []);
  return [
    ...timingEvidence,
    {blockedTranscriptToBubbleMs},
    'Foreground reply does not flash; unavailable transcript releases the unread indicator',
    'before and after acknowledgement: switch, settle, project, prefetch, and exact read',
    'late publication stays badge-free after a long follow-up and after switching topics',
    'a subsequent unseen reply stays unread until revealed, including above/below the viewport, Search, Files and menus',
    'unread persists when Wings is closed before the saved reply'
  ];
});
