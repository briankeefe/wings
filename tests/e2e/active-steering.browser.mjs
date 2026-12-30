import assert from 'node:assert/strict';
import {
  attachmentPicker,
  button,
  checkBlockedReturn,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('active-steering', async ({context, page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const submits = [],
    steers = [],
    replies = [],
    starts = [];
  let interrupts = 0,
    completedTools = 0,
    fault;
  let dropSend = false;
  let resumeAcknowledgement;
  let holdIdle = false,
    resumeIdle;
  let historyGate;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const pending = new Map();
    const heldHistory = new Set();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (
        historyGate &&
        frame.method === 'topic.history' &&
        frame.params.session_id === historyGate.topicId
      )
        heldHistory.add(frame.id);
      if (frame.method === 'prompt.submit') {
        submits.push(frame.params.text);
        if (dropSend) {
          dropSend = false;
          return browser.close();
        }
      }
      if (frame.method === 'session.interrupt') interrupts++;
      if (frame.method !== 'session.steer') return stock.send(raw);
      steers.push(frame.params);
      pending.set(frame.id, fault);
      if (fault === 'topic') frame.params.expected_target = 'no-longer-current';
      if (fault === 'generation') frame.params.execution_generation--;
      stock.send(JSON.stringify(frame));
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (historyGate && heldHistory.delete(frame.id)) {
        const fail = () =>
          browser.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: frame.id,
              error: {code: -32000, message: 'Fixture history unavailable'}
            })
          );
        if (historyGate.fail) fail();
        else if (!historyGate.release) {
          historyGate.release = () => {
            historyGate.fail = true;
            fail();
          };
        } else browser.send(raw);
        return;
      }
      if (frame.params?.type === 'message.start')
        starts.push(frame.params.admission_id);
      if (frame.params?.type === 'tool.complete') completedTools++;
      if (
        holdIdle &&
        frame.params?.type === 'session.info' &&
        frame.params.payload?.running === false
      ) {
        resumeIdle = () => browser.send(raw);
        return;
      }
      if (!pending.has(frame.id)) return browser.send(raw);
      const attempt = pending.get(frame.id);
      pending.delete(frame.id);
      replies.push(frame.error?.data?.reason ?? frame.result?.status);
      if (attempt === 'drop') return browser.close();
      if (attempt === 'hold') {
        resumeAcknowledgement = () => browser.send(raw);
        return;
      }
      browser.send(raw);
    });
  });
  const release = async path => {
    assert.equal(
      (
        await fetch(`${process.env.CHANNELS_TEST_MODEL}/${path}`, {
          method: 'POST'
        })
      ).status,
      204
    );
  };
  await createTopic(page, 'Steering fixture');
  const steer = button(page, 'Steer'),
    send = button(page, 'Send'),
    message = draft(page);
  const notice = page.locator('#notice');
  const assistant = page.getByRole('article', {name: 'Assistant', exact: true});
  const user = page.getByRole('article', {name: 'User', exact: true});
  const userTexts = () =>
    user.evaluateAll(rows =>
      rows.map(
        row => row.querySelector(':scope > p:not(.file-note)')?.textContent
      )
    );
  const target = await send.boundingBox();
  assert.deepEqual([target?.width, target?.height], [44, 44]);
  assert.equal(await steer.isVisible(), false);
  const live = page.locator('.tool-live');
  const comet = page.locator('#reply-comet');
  assert.equal(await live.count(), 0);
  await message.fill('Steering tool turn');
  if (phone) {
    await message.press('Enter');
    assert.equal(await message.inputValue(), 'Steering tool turn\n');
    assert.deepEqual(submits, []);
    await send.tap();
  } else await send.click();
  await status(page, 'Receiving reply');
  await comet.waitFor();
  assert.equal(
    await live.count(),
    0,
    'No timeline activity appears before the first call'
  );
  assert.deepEqual(
    await steer.boundingBox(),
    target,
    'Steer reuses the Send button position and size'
  );
  assert.equal(await send.count(), 0);
  assert.equal(await page.locator('#composer button[type=submit]').count(), 1);
  assert.equal(
    await steer.getAttribute('title'),
    'Steer this reply (text only)'
  );
  const ax = await page.context().newCDPSession(page);
  const {root} = await ax.send('DOM.getDocument');
  const {nodeId} = await ax.send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: '#send'
  });
  const {
    nodes: [steerNode]
  } = await ax.send('Accessibility.getPartialAXTree', {
    nodeId,
    fetchRelatives: false
  });
  assert.equal(steerNode.description?.value, 'Text only.');
  await ax.detach();
  assert.equal(await notice.textContent(), '');
  assert.equal(await steer.isEnabled(), false, 'Steer needs draft text');
  await message.fill('Change the tool turn answer');
  const chooser = await attachmentPicker(page);
  await chooser.setFiles({
    name: 'note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('fixture')
  });
  assert.equal(
    await steer.isEnabled(),
    false,
    'Steer must not send or drop attached files'
  );
  await checkBlockedReturn(page);
  await page.locator('#draft-images button').click();
  assert.equal(await steer.isEnabled(), true);
  await screenshot('steer-available');
  assert.deepEqual(submits, ['Steering tool turn']);
  assert.equal(
    steers.length,
    0,
    'Enter must not steer while attachments are selected'
  );

  for (const refusal of ['topic', 'generation']) {
    fault = refusal;
    await steer.click();
    await eventually(
      async () =>
        (await notice.textContent()).includes('Your draft is intact.'),
      'Steering refusal is visible'
    );
    assert.equal(await message.inputValue(), 'Change the tool turn answer');
    assert.equal(
      await user
        .getByText('Change the tool turn answer', {exact: true})
        .count(),
      0
    );
  }
  assert.deepEqual(replies, ['stale_topic', 'stale_generation']);
  await screenshot('steer-refused');
  fault = undefined;
  await message.press('Enter');
  if (phone) {
    assert.equal(await message.inputValue(), 'Change the tool turn answer\n');
    assert.equal(steers.length, 2, 'Return cannot issue new guidance');
    await steer.tap();
  }
  const guidance = user.getByText('Change the tool turn answer', {exact: true});
  await guidance.waitFor();
  assert.equal(await message.inputValue(), '');
  assert.equal(replies.at(-1), 'queued');
  assert.deepEqual(await page.locator('#thread article').allTextContents(), [
    'Steering tool turn',
    'Change the tool turn answer'
  ]);
  assert.equal(await assistant.count(), 0, 'The first reply is still held');
  assert.equal(
    await comet.isVisible(),
    true,
    'Confirmed Steer keeps the comet'
  );
  await context.setOffline(true);
  await status(page, 'Offline');
  assert.equal(await comet.isVisible(), false);
  await context.setOffline(false);
  await status(page, 'Receiving reply');
  // The retained status can precede verification on the replacement socket.
  await comet.waitFor();
  assert.equal(
    await guidance.count(),
    1,
    'Reconnect keeps one acknowledged bubble before persistence'
  );
  await screenshot('steer-confirmed-while-running');
  await page.reload();
  await status(page, 'Receiving reply');
  assert.equal(await comet.isVisible(), true);
  assert.equal(
    await guidance.count(),
    0,
    'Reload cannot restore an acknowledgement-only bubble'
  );
  const topicId = decodeURIComponent(new URL(page.url()).hash.slice(7));
  await button(page, 'Topic actions').click();
  const gate = (historyGate = {topicId});
  await button(page, 'Pin topic').click();
  const failHistory = await eventually(
    () => gate.release,
    'Stock history held during an ordinary pin refresh'
  );
  assert.equal(await comet.isVisible(), true, 'A refresh keeps the comet');
  failHistory();
  await status(page, 'History unavailable');
  historyGate = undefined;
  assert.equal(await comet.isVisible(), false, 'A failed read hides the comet');
  await button(page, 'Try again').click();
  await status(page, 'Receiving reply');
  await comet.waitFor();
  await release('release-tool');
  await eventually(() => completedTools === 5, 'Stock finished all five tools');
  await eventually(
    async () =>
      (await live.innerText()) === 'Running a command…' &&
      !(await live.locator('.tool-wave').count()),
    'The latest completed call stays visible while the reply is active'
  );
  await status(page, 'Running a command…');
  await screenshot('latest-tool');
  const indicator = () =>
    live.evaluate(row => {
      const dot = getComputedStyle(row, '::before');
      return {
        color: dot.backgroundColor,
        width: dot.width,
        height: dot.height,
        animation: dot.animationName
      };
    });
  const dot = await indicator();
  assert.notEqual(
    dot.color,
    'rgba(0, 0, 0, 0)',
    'The live dot remains painted once the tool finishes'
  );
  assert.deepEqual(
    [dot.width, dot.height, dot.animation],
    ['6px', '6px', 'none']
  );
  assert.equal(
    await page
      .getByRole('status')
      .filter({hasText: /^Running a command…$/})
      .count(),
    1
  );
  assert.equal(
    await live.getAttribute('aria-hidden'),
    'true',
    'The visible label does not announce separately'
  );
  assert.equal(
    await comet.isVisible(),
    true,
    'The comet stays visible alongside the live tool'
  );
  await page.emulateMedia({reducedMotion: 'reduce'});
  assert.deepEqual(
    await indicator(),
    dot,
    'Reduced motion preserves the steady dot'
  );
  assert.equal(await comet.isVisible(), true);
  await page.emulateMedia({reducedMotion: 'no-preference'});
  const bookmark = page.url();
  const otherTopic = page.getByRole('button', {name: /^Fixture Matrix topic/});
  if (!(await otherTopic.isVisible()))
    await button(page, 'Back to Topics').click();
  await otherTopic.click();
  await status(page, 'Ready');
  assert.equal(await comet.isVisible(), false);
  assert.equal(
    await live.count(),
    0,
    'A different topic never shows the active tool'
  );
  await page.goto(bookmark);
  await status(page, 'Running a command…');
  assert.equal(await comet.isVisible(), true);
  assert.equal(
    await live.innerText(),
    'Running a command…',
    'Returning to the running reply restores its latest tool'
  );
  await release('release-reply');
  await assistant.getByText('Guidance reached the current turn.').waitFor();
  await status(page, 'Ready');
  assert.equal(await live.count(), 0);
  assert.equal(await comet.isVisible(), false);
  assert.equal(
    await page.getByText('Tool activity', {exact: true}).isVisible(),
    true
  );
  assert.deepEqual(
    (await assistant.locator('.reply-copy').allTextContents()).map(text =>
      text.trim()
    ),
    ['Guidance reached the current turn.']
  );
  assert.deepEqual(await userTexts(), [
    'Steering tool turn',
    'Change the tool turn answer'
  ]);
  assert.match(starts[0] ?? '', /^[a-f0-9]{32}$/);
  assert.equal(new Set(starts).size, 1);
  assert.equal(await steer.isVisible(), false);
  await screenshot('steer-in-current-reply');
  const activity = page.locator('details.tool-trace');
  assert.equal(
    await activity.getAttribute('open'),
    null,
    'Settled tool activity starts collapsed'
  );
  const summary = activity.locator('summary');
  const checkSummary = async () => {
    assert.equal(
      await summary.getByText('5 calls', {exact: true}).isVisible(),
      true,
      'The total includes the failed command'
    );
    assert.doesNotMatch(await summary.innerText(), /\bfailed\b/i);
    const accessibleSummary = await summary.ariaSnapshot();
    assert.match(accessibleSummary, /Tool activity.*5 calls/);
    assert.doesNotMatch(accessibleSummary, /\bfailed\b/i);
  };
  await checkSummary();
  await summary.click();
  await checkSummary();
  assert.deepEqual(
    (await activity.getByRole('listitem').allTextContents()).map(text =>
      text.trim()
    ),
    ['Run command ×3', 'Read file', 'Run command']
  );
  await screenshot('grouped-tool-activity');
  await page.reload();
  await status(page, 'Ready');
  assert.equal(
    await guidance.count(),
    1,
    'Reload restores the persisted mid-turn steer without its model wrapper'
  );

  const startLate = async guidance => {
    await message.fill('Steering late turn');
    await send.click();
    await release('wait-late');
    await status(page, 'Receiving reply');
    assert.equal(await comet.isVisible(), true);
    assert.equal(
      await live.count(),
      0,
      'A new turn does not inherit the previous tool label'
    );
    await message.fill(guidance);
  };
  await startLate('Late steering guidance, confirmed');
  await steer.click();
  assert.equal(await message.inputValue(), '');
  const late = user.getByText('Late steering guidance, confirmed', {
    exact: true
  });
  await late.waitFor();
  assert.equal(replies.at(-1), 'queued');
  assert.equal(await notice.textContent(), '');
  await message.fill('Late steering guidance, confirmed');
  await steer.click();
  await eventually(
    async () => (await late.count()) === 2,
    'Two deliberate identical steers each appear live'
  );
  holdIdle = true;
  await release('release');
  const followUp = assistant.getByText('Stock Hermes ran a follow-up.');
  await followUp.waitFor();
  await eventually(
    () => resumeIdle,
    'The stock transcript arrives before the idle event'
  );
  await comet.waitFor({state: 'hidden'});
  await message.fill('A new explicit send');
  assert.equal(
    await send.isEnabled(),
    false,
    'A held idle event cannot authorize Send'
  );
  await message.fill('');
  assert.equal(await notice.textContent(), '');
  assert.deepEqual(await userTexts(), [
    'Steering tool turn',
    'Change the tool turn answer',
    'Steering late turn',
    'Late steering guidance, confirmed\nLate steering guidance, confirmed'
  ]);
  const conversation = await page
    .locator('#thread article.yours > p, #thread article .reply-copy')
    .allTextContents();
  assert.deepEqual(
    conversation.slice(-4).map(text => text.trim()),
    [
      'Steering late turn',
      'The original reply finished.',
      'Late steering guidance, confirmed\nLate steering guidance, confirmed',
      'Stock Hermes ran a follow-up.'
    ]
  );
  holdIdle = false;
  resumeIdle();
  await status(page, 'Ready');
  assert.equal(await comet.isVisible(), false);
  await screenshot('steer-late-confirmed');

  await startLate('Late steering guidance');
  fault = 'drop';
  await steer.click();
  await eventually(
    () => replies.length === 6,
    'Hermes acknowledged the late steer'
  );
  assert.equal(replies.at(-1), 'queued');
  await eventually(
    async () =>
      (await notice.textContent()).includes('Steering wasn’t confirmed'),
    'Lost acknowledgement is explicit'
  );
  await status(page, 'Receiving reply');
  assert.equal(
    await user.getByText('Late steering guidance', {exact: true}).count(),
    0,
    'A dropped acknowledgement never creates a speculative bubble'
  );
  await release('release');
  await followUp.nth(1).waitFor();
  await status(page, 'Ready');
  await eventually(
    async () =>
      (await notice.textContent()).includes('Steering wasn’t confirmed'),
    'Lost acknowledgment is explicit after reconnect'
  );
  const preservedDraft = await message.inputValue();
  assert.equal(
    preservedDraft,
    '',
    'An unconfirmed steer is not an editable draft'
  );
  assert.deepEqual(
    (await assistant.locator('.reply-copy').allTextContents()).map(text =>
      text.trim()
    ),
    [
      'Guidance reached the current turn.',
      'The original reply finished.',
      'Stock Hermes ran a follow-up.',
      'The original reply finished.',
      'Stock Hermes ran a follow-up.'
    ]
  );
  assert.equal(
    (await userTexts()).filter(text => text === 'Late steering guidance')
      .length,
    1
  );
  assert.equal(await steer.isVisible(), false);
  await screenshot('steer-unconfirmed');
  const recover = button(page, 'Recover unconfirmed guidance');
  await recover.waitFor();
  await message.fill('Separate draft after lost acknowledgement');
  assert.ok(await recover.isDisabled());
  await page.reload();
  await status(page, 'Ready');
  assert.equal(
    await message.inputValue(),
    'Separate draft after lost acknowledgement'
  );
  assert.ok(await recover.isDisabled());
  await message.fill('');
  await recover.click();
  assert.equal(await message.inputValue(), 'Late steering guidance');
  assert.equal(steers.length, 6, 'Explicit recovery only restores the text');
  await message.fill('');
  await startLate('Late steering guidance, transcript first');
  fault = 'hold';
  await steer.click();
  await eventually(
    () => resumeAcknowledgement,
    'Stock acknowledged before releasing the RPC response'
  );
  assert.equal(
    await message.inputValue(),
    '',
    'Steer clears before acknowledgement'
  );
  await message.fill('Late steering guidance, transcript first');
  const nextFile = await attachmentPicker(page);
  await nextFile.setFiles({
    name: 'next-draft.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('A separate attachment')
  });
  const nextAttachment = button(page, 'Remove next-draft.txt');
  await nextAttachment.waitFor();
  assert.ok(
    await page.locator('#send').isDisabled(),
    'A new draft cannot repeat an in-flight steer'
  );
  await release('release');
  const transcriptFirst = user.getByText(
    'Late steering guidance, transcript first',
    {exact: true}
  );
  await transcriptFirst.waitFor();
  resumeAcknowledgement();
  await eventually(
    () => send.isEnabled(),
    'The delayed acknowledgement settled'
  );
  assert.equal(
    await message.inputValue(),
    'Late steering guidance, transcript first'
  );
  assert.ok(
    await nextAttachment.isVisible(),
    'Acknowledgement leaves the newer attachment'
  );
  assert.equal(
    await transcriptFirst.count(),
    1,
    'An acknowledgement after the transcript does not add another bubble'
  );

  async function dropLate(guidance) {
    const prior = replies.length;
    await startLate(guidance);
    fault = 'drop';
    await steer.click();
    await eventually(() => replies.length > prior, 'Stock acknowledged Steer');
    assert.equal(replies.at(-1), 'queued');
    await release('release');
    await user.getByText(guidance, {exact: true}).waitFor();
    await status(page, 'Ready');
  }

  const dismissSteer = button(page, 'Dismiss unconfirmed guidance');
  const checkDelivery = button(page, 'Check delivery');
  const dismissSend = button(page, 'Dismiss unconfirmed message');
  const dismissedText = 'Late steering guidance to dismiss';
  const unrelated = 'An unrelated unconfirmed Send in the same topic';
  const unrelatedBubble = page
    .getByRole('article', {name: 'Unconfirmed user message'})
    .getByText(unrelated, {exact: true});

  await dropLate(dismissedText);
  dropSend = true;
  await message.fill(unrelated);
  await send.click();
  await checkDelivery.waitFor();
  await unrelatedBubble.waitFor();
  const newer = 'Keep this draft and its attachment';
  await message.fill(newer);
  const picker = await attachmentPicker(page);
  await picker.setFiles({
    name: 'keep-draft.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Not part of either submission')
  });
  const keepFile = button(page, 'Remove keep-draft.txt');
  await keepFile.waitFor();
  assert.ok(await recover.isDisabled());
  assert.equal(await dismissSend.isVisible(), false);
  await screenshot('steer-dismiss-available');
  await dismissSteer.click();
  assert.equal(await message.inputValue(), newer);
  assert.ok(await keepFile.isVisible());
  assert.equal(await recover.isVisible(), false);
  assert.doesNotMatch(await notice.textContent(), /Steering wasn’t confirmed/);
  assert.ok(await checkDelivery.isVisible());
  assert.ok(await unrelatedBubble.isVisible());
  assert.equal(await dismissSend.isVisible(), false);
  const deliveryTexts = await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('channels.webapp.drafts.v1'))[2].map(
      row => row.at(-1)
    )
  );
  assert.deepEqual(
    deliveryTexts,
    [unrelated],
    'Dismiss frees only the Steer slot'
  );
  assert.equal(await user.getByText(dismissedText, {exact: true}).count(), 1);
  await screenshot('steer-dismissed');
  await keepFile.click();
  await page.reload();
  await checkDelivery.waitFor();
  assert.equal(await dismissSteer.isVisible(), false);
  assert.equal(await message.inputValue(), newer);
  await checkDelivery.click();
  await dismissSend.waitFor();
  await dismissSend.click();
  assert.equal(await message.inputValue(), newer);

  // Overlong guidance is only kept in memory. A reload offers one Dismiss.
  await dropLate('Late steering guidance not saved: ' + 'x'.repeat(16 * 1024));
  await page.reload();
  await status(page, 'Ready');
  await dismissSteer.waitFor();
  assert.equal(await recover.isVisible(), false);
  assert.equal(await page.getByRole('button', {name: /^Dismiss/}).count(), 1);
  assert.match(await notice.textContent(), /Guidance text wasn’t saved/);
  await screenshot('steer-dismiss-without-text');
  await dismissSteer.click();
  assert.equal(await message.inputValue(), '');
  assert.doesNotMatch(await notice.textContent(), /Steering wasn’t confirmed/);
  assert.deepEqual(submits, [
    'Steering tool turn',
    'Steering late turn',
    'Steering late turn',
    'Steering late turn',
    'Steering late turn',
    unrelated,
    'Steering late turn'
  ]);
  assert.equal(
    steers.length,
    9,
    'Neither a refusal nor reconnection auto-retries steering'
  );
  assert.equal(interrupts, 0);
  return {submits, steerReplies: replies, interrupts, preservedDraft};
});
