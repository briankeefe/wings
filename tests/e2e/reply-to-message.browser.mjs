import assert from 'node:assert/strict';
import {
  button,
  checkBlockedReturn,
  createTopic,
  draft,
  eventually,
  recentHistoryRecords,
  run,
  status
} from './browser.mjs';

await run('reply-to-message', async ({context, page, screenshot}) => {
  const submissions = [],
    steering = [];
  let continued = false;
  let heldHistory;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const held = new Map();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'prompt.submit') submissions.push(frame.params);
      if (frame.method === 'session.steer') steering.push(frame.params.text);
      if (frame.method !== 'session.transcript') return stock.send(raw);
      continued ||= Boolean(frame.params.cursor);
      if (heldHistory) held.set(frame.id, heldHistory);
      stock.send(
        JSON.stringify({...frame, params: {...frame.params, limit: 1}})
      );
    });
    stock.onMessage(async raw => {
      const {id} = JSON.parse(raw);
      const gate = held.get(id);
      if (gate) {
        held.delete(id);
        await gate.promise;
      }
      browser.send(raw);
    });
  });
  await createTopic(page, 'Vocabulary fixture');
  const message = draft(page),
    send = button(page, 'Send');
  const excerpt = page.locator('#reply-excerpt'),
    remove = button(page, 'Remove reply quote');
  const user = page.getByRole('article', {name: 'User', exact: true});
  const assistant = page.getByRole('article', {name: 'Assistant', exact: true});
  const question = 'Show the vocabulary card';
  const correction = 'Show a different vocabulary card.\nKeep it concise.';
  const sentQuestion = user.filter({
    has: page.getByText(question, {exact: true})
  });
  const userActions = button(sentQuestion, 'Message actions');
  const edit = button(sentQuestion, 'Edit and resend');
  const submittedText = () => submissions.map(({text}) => text);
  const definition = 'Laconic means using very few words.';
  const followup = 'Use it in a sentence.';
  const original = assistant.filter({hasText: definition});
  const actions = button(original, 'Message actions'),
    reply = button(original, 'Reply');
  const phone = process.argv[2] === 'phone';
  const touch = phone ? await context.newCDPSession(page) : null;
  async function hold({
    move = false,
    select = false,
    duration = 650,
    row = original
  } = {}) {
    await row.scrollIntoViewIfNeeded();
    const box = await row.boundingBox();
    const start = {
      x: Math.round(box.x + box.width - (row === original ? 12 : 5)),
      y: Math.round(box.y + 14)
    };
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [start]
    });
    if (move)
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{x: start.x - 45, y: start.y}]
      });
    await new Promise(resolve => setTimeout(resolve, duration));
    if (select)
      await original
        .locator('.reply-copy p')
        .first()
        .evaluate(el => getSelection().selectAllChildren(el));
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: []
    });
  }
  const openActions = async () => {
    if (phone) await hold();
    else {
      await original.hover();
      await actions.click();
    }
    await reply.waitFor();
  };
  const selectReply = async () => {
    await openActions();
    await reply.click();
  };
  async function openEdit() {
    if (phone) await hold({row: sentQuestion});
    else {
      await sentQuestion.hover();
      await userActions.click();
    }
    await edit.waitFor();
  }
  await message.fill(question);
  await send.click();
  await original.waitFor();
  await status(page, 'Ready');
  assert.ok(continued, 'Wings read a real older transcript page');
  const rowId = await original.getAttribute('data-id');
  const originalText = await original.locator('.reply-copy').textContent();
  assert.match(originalText, /cache\/scratch\/card\.html/);
  const questionRow = await sentQuestion.getAttribute('data-id');
  await userActions.waitFor();
  assert.equal(await edit.count(), 0, 'Closed user actions are not exposed');
  assert.equal(
    await userActions.evaluate(el => getComputedStyle(el).opacity),
    '0'
  );
  const copy = button(original, 'Copy');
  assert.equal(await copy.count(), 0, 'Closed actions are not exposed');
  const opacity = () => actions.evaluate(el => getComputedStyle(el).opacity);
  if (!phone) {
    assert.equal(await opacity(), '0');
    await original.hover();
    assert.equal(await opacity(), '1');
    await page.mouse.move(1, 1);
    assert.equal(await opacity(), '0');
    await original.focus();
    await page.keyboard.press('Tab');
    assert.ok(await actions.evaluate(el => el === document.activeElement));
    assert.equal(await opacity(), '1');
    await page.keyboard.press('Enter');
    assert.ok(await copy.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    assert.equal(await copy.count(), 0);
    assert.ok(await actions.evaluate(el => el === document.activeElement));
    assert.equal(
      await opacity(),
      '1',
      'Escape restores a visible keyboard trigger'
    );
  } else {
    assert.equal(await opacity(), '0');
    await hold({duration: 50});
    assert.equal(await copy.count(), 0, 'A tap does not open actions');
    await hold({move: true});
    assert.equal(await copy.count(), 0, 'A drag does not open actions');
    // Headless touch does not expose the OS selection UI. Establish the selection before release.
    await hold({select: true});
    assert.match(
      await page.evaluate(() => getSelection().toString()),
      /Laconic/,
      'The gesture leaves selection intact'
    );
    assert.equal(await copy.count(), 0, 'Text selection takes precedence');
    await page.getByRole('heading', {name: 'Vocabulary fixture'}).tap();
    await openActions();
    assert.equal(
      await opacity(),
      '0',
      'Long press shows the popover without the ellipsis'
    );
    await screenshot('long-press-open');
    await page.getByRole('heading', {name: 'Vocabulary fixture'}).tap();
    assert.equal(await copy.count(), 0, 'Tapping outside closes actions');
    assert.equal(
      await opacity(),
      '0',
      'Dismissing a touch popover keeps the ellipsis hidden'
    );
  }
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openActions();
  await copy.click();
  await original
    .getByRole('status')
    .filter({hasText: /Copied.*1 line omitted/i})
    .waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    definition
  );
  assert.equal(
    await excerpt.isVisible(),
    false,
    'Copy does not select a reply'
  );
  assert.equal(await copy.count(), 0, 'Copy closes actions');
  await screenshot('copy-omitted');
  await actions.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal(await reply.count(), 0, 'Reply closes actions');
  assert.equal(await excerpt.textContent(), definition);
  assert.equal(await send.isEnabled(), false, 'A quote alone does not send');
  assert.ok(await message.evaluate(field => field === document.activeElement));
  await message.fill('A draft to keep');
  await openEdit();
  await edit.click();
  assert.equal(await message.inputValue(), 'A draft to keep');
  assert.equal(await excerpt.textContent(), definition);
  await remove.click();
  assert.equal(await message.inputValue(), 'A draft to keep');
  assert.equal(await excerpt.isVisible(), false);
  assert.deepEqual(
    submittedText(),
    [question],
    'Selecting and canceling never submit'
  );

  await message.fill('');
  if (phone) await openEdit();
  else {
    await sentQuestion.focus();
    await page.keyboard.press('Tab');
    assert.ok(await userActions.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Enter');
    assert.ok(await edit.evaluate(el => el === document.activeElement));
  }
  await screenshot('edit-and-resend-action');
  await edit.click();
  assert.equal(await message.inputValue(), question);
  assert.ok(await message.evaluate(el => el === document.activeElement));
  assert.deepEqual(submittedText(), [question], 'Editing never submits');
  await message.fill(correction);
  await screenshot('edit-and-resend-draft');
  await send.click();
  await user.getByText(correction, {exact: true}).waitFor();
  await status(page, 'Ready');
  assert.deepEqual(submittedText(), [question, correction]);
  assert.notEqual(submissions[0].submission_id, submissions[1].submission_id);
  assert.ok(submissions[1].require_idle);
  assert.ok(
    Object.keys(submissions[1]).every(key => !key.includes('truncate'))
  );
  await eventually(
    async () =>
      JSON.stringify(await recentHistoryRecords(page)).includes(
        JSON.stringify(correction)
      ),
    'The exact corrected turn is saved to the preview cache'
  );
  const gate = (heldHistory = Promise.withResolvers());
  await page.reload();
  await sentQuestion.waitFor();
  assert.equal(
    await userActions.count(),
    0,
    'Cached-only user text has no edit action'
  );
  assert.equal(await message.inputValue(), '');
  heldHistory = undefined;
  gate.resolve();
  await status(page, 'Ready');
  assert.equal(await sentQuestion.getAttribute('data-id'), questionRow);
  await user.getByText(correction, {exact: true}).waitFor();
  await userActions.waitFor();
  assert.deepEqual(
    submittedText(),
    [question, correction],
    'Reload never resubmits'
  );

  // A selected quote is still a normal Send, even while a different turn is running.
  await message.fill('Timeline first turn, held by the fixture');
  await send.click();
  await status(page, 'Receiving reply');
  await openEdit();
  await edit.click();
  assert.equal(await message.inputValue(), '');
  assert.match(await page.locator('#notice').textContent(), /Wait for Hermes/);
  await original.scrollIntoViewIfNeeded();
  await selectReply();
  await message.fill(followup);
  assert.equal(await excerpt.textContent(), definition);
  assert.equal(await button(page, 'Steer').count(), 0);
  assert.equal(await send.isEnabled(), false);
  await checkBlockedReturn(page);
  assert.equal(submissions.length, 3);
  assert.deepEqual(steering, []);
  assert.equal(
    (
      await fetch(`${process.env.CHANNELS_TEST_MODEL}/release`, {
        method: 'POST'
      })
    ).status,
    204
  );
  await status(page, 'Ready');
  assert.equal(
    submissions.length,
    3,
    'Becoming idle must not send a quoted draft'
  );

  const other = page.getByRole('button', {name: /^Fixture Matrix topic/});
  if (!(await other.isVisible())) await button(page, 'Back to Topics').click();
  await other.click();
  await status(page, 'Ready');
  assert.equal(await excerpt.isVisible(), false);
  assert.equal(await message.inputValue(), '');
  if (await button(page, 'Back to Topics').isVisible())
    await button(page, 'Back to Topics').click();
  await button(page, 'Vocabulary fixture').click();
  await status(page, 'Ready');
  assert.equal(await excerpt.textContent(), definition);
  assert.equal(await message.inputValue(), followup);
  assert.equal(await original.getAttribute('data-id'), rowId);

  let rejectUpload;
  const uploading = new Promise(resolve => {
    rejectUpload = resolve;
  });
  await page.route(
    '**/media/file-uploads/*',
    route => new Promise(resolve => rejectUpload(() => resolve(route.abort())))
  );
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button(page, 'Attach files').click()
  ]);
  await chooser.setFiles({
    name: 'note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Fixture')
  });
  await openEdit();
  await edit.click();
  assert.equal(await button(page, 'Remove note.txt').isVisible(), true);
  assert.equal(await message.inputValue(), followup);
  await send.click();
  const reject = await uploading;
  const pending = page.getByRole('article', {name: 'Unconfirmed user message'});
  assert.match(await pending.textContent(), /note\.txt/);
  assert.equal(await button(pending, 'Message actions').count(), 0);
  assert.equal(await message.inputValue(), '');
  assert.equal(await excerpt.isVisible(), false);
  assert.equal(await button(page, 'Remove note.txt').isVisible(), false);
  await message.fill('Newer draft in the original topic');
  if (phone) await button(page, 'Back to Topics').click();
  await other.click();
  await status(page, 'Ready');
  await message.fill('Unrelated topic draft');
  reject();
  assert.equal(await message.inputValue(), 'Unrelated topic draft');
  assert.equal(await button(page, 'Recover unsent draft').isVisible(), false);
  if (phone) await button(page, 'Back to Topics').click();
  await button(page, 'Vocabulary fixture').click();
  await eventually(
    async () =>
      (await page.locator('#notice').textContent()).includes(
        'Attachment upload failed'
      ),
    'Expected a definite send failure from the attachment upload'
  );
  const recover = button(page, 'Recover unsent draft');
  assert.equal(await message.inputValue(), 'Newer draft in the original topic');
  assert.equal(await recover.isEnabled(), false);
  await message.fill('');
  await recover.click();
  assert.equal(await message.inputValue(), followup);
  assert.equal(await excerpt.textContent(), definition);
  assert.equal(submissions.length, 3);
  assert.equal(await pending.count(), 0);
  await button(page, 'Remove note.txt').click();
  await remove.click();

  await button(page, 'Topic actions').click();
  await button(page, 'Topic settings').click();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await status(page, 'Ready');
  assert.equal(
    await userActions.count(),
    0,
    'Fresh context cannot edit an earlier message'
  );
  assert.equal(
    await send.isEnabled(),
    false,
    'Start fresh still requires reviewing a draft from the old context'
  );
  await button(page, 'Use draft in this context').click();
  await selectReply();
  assert.equal(await excerpt.textContent(), definition);
  assert.equal(await original.getAttribute('data-id'), rowId);
  const quoteBox = await page.locator('#reply-draft').boundingBox();
  assert.ok(
    quoteBox.height <= 46,
    'One compact row includes the remove target'
  );
  assert.equal(await message.inputValue(), followup);
  await screenshot('quote-selected');
  await send.click();
  await assistant
    .getByText('Model received the exact quote.', {exact: true})
    .waitFor();
  await status(page, 'Ready');
  assert.deepEqual(submittedText(), [
    question,
    correction,
    'Timeline first turn, held by the fixture',
    `Replying to an earlier assistant message:\n> ${definition}\n\n${followup}`
  ]);
  assert.equal(
    await button(user.filter({hasText: followup}), 'Message actions').count(),
    0,
    'A generated quote is not offered for editing'
  );
  assert.equal(
    await original.locator('.reply-copy').textContent(),
    originalText,
    'Reply did not edit the historical message'
  );
  assert.equal(await excerpt.isVisible(), false);
  assert.equal(await message.inputValue(), '');
  if (phone) await button(page, 'Back to Topics').click();
  await button(page, 'App settings').click();
  const always = page.getByRole('switch', {name: 'Always show Copy and Reply'});
  assert.equal(await always.isChecked(), false);
  await always.click();
  const settings = page.getByRole('dialog').filter({has: always});
  await button(settings, 'Back').click();
  if (phone) await button(page, 'Vocabulary fixture').click();
  await copy.waitFor();
  assert.equal(await actions.count(), 0, 'Direct actions replace the ellipsis');
  await page.reload();
  await copy.waitFor();
  assert.equal(await actions.count(), 0, 'Direct actions persist after reload');
  await reply.click();
  assert.equal(
    await excerpt.textContent(),
    definition,
    'Direct Reply selects the same quote'
  );
  await screenshot('always-show');
  await remove.click();
  // A fragment that looks harmless alone must not bypass its source line.
  await original
    .locator('.reply-copy p')
    .last()
    .evaluate(el => {
      const start = el.firstChild.data.indexOf('scratch');
      getSelection().setBaseAndExtent(
        el.firstChild,
        start,
        el.firstChild,
        start + 7
      );
    });
  assert.equal(await page.evaluate(() => getSelection().toString()), 'scratch');
  await reply.click();
  assert.equal(await excerpt.isVisible(), false);
  assert.match(
    await original.getByRole('status').textContent(),
    /can’t be quoted/
  );
  return {
    stockModelReceivedExactQuote: true,
    persistedPage: true,
    freshContext: true,
    cancelKeptText: true,
    uploadFailureKeptQuote: true,
    topicScopedDraft: true,
    editResendPreservedOriginal: true,
    noSteeringOrAutosend: true
  };
});
