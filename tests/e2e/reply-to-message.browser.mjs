import assert from 'node:assert/strict';
import {
  attachmentPicker,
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
  const topic = page.getByRole('button', {name: /^Vocabulary fixture\b/});
  const message = draft(page),
    send = button(page, 'Send');
  const excerpt = page.locator('#reply-excerpt'),
    remove = button(page, 'Remove reply quote');
  const user = page.getByRole('article', {name: 'User', exact: true});
  const assistant = page.getByRole('article', {name: 'Assistant', exact: true});
  const question = 'Show the vocabulary card';
  const correction =
    'Show a different vocabulary card.\nKeep the definition concise and include one example sentence an English learner can read without looking up more words.';
  const sentQuestion = user.filter({
    has: page.getByText(question, {exact: true})
  });
  const userActions = sentQuestion.locator('.message-actions');
  const edit = button(sentQuestion, 'Edit and resend');
  const submittedText = () => submissions.map(({text}) => text);
  const definition = 'Laconic means using very few words.';
  const followup = 'Use it in a sentence.';
  const original = assistant.filter({hasText: definition});
  const reply = button(original, 'Reply');
  const phone = process.argv[2] === 'phone';
  const touch = phone ? await context.newCDPSession(page) : null;
  async function hold({
    move = false,
    cancel = false,
    androidSelection = false,
    duration = 650,
    row = original
  } = {}) {
    const text = row.locator('p').first();
    await text.scrollIntoViewIfNeeded();
    const start = await text.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = range.getClientRects()[0];
      return {
        x: Math.round(box.x + box.width / 2),
        y: Math.round(box.y + box.height / 2)
      };
    });
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [start]
    });
    if (androidSelection)
      await text.evaluate(el => {
        // Native Chrome selects a word before its contextmenu and touchcancel.
        getSelection().setBaseAndExtent(el.firstChild, 0, el.firstChild, 7);
        el.dispatchEvent(
          new PointerEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            pointerType: 'touch'
          })
        );
      });
    if (move)
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{x: start.x - 45, y: start.y}]
      });
    await new Promise(resolve => setTimeout(resolve, duration));
    await touch.send('Input.dispatchTouchEvent', {
      type: cancel ? 'touchCancel' : 'touchEnd',
      touchPoints: []
    });
  }
  const rightClick = row => row.locator('p').first().click({button: 'right'});
  const openActions = async () => {
    if (phone) await hold();
    else await rightClick(original);
    await reply.waitFor();
  };
  const selectReply = async () => {
    await openActions();
    await reply.click();
  };
  async function openEdit() {
    if (phone) await hold({row: sentQuestion});
    else await rightClick(sentQuestion);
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
  await userActions.waitFor({state: 'attached'});
  assert.equal(await edit.count(), 0, 'Closed user actions are not exposed');
  const originalKey = button(original, 'Message actions');
  const userKey = button(sentQuestion, 'Message actions');
  const copy = button(original, 'Copy');
  assert.equal(await copy.count(), 0, 'Closed actions are not exposed');
  const heading = page.getByRole('heading', {name: 'Vocabulary fixture'});
  if (!phone) {
    await original.hover();
    await screenshot('hover-reply');
    assert.equal(
      await originalKey.evaluate(el => getComputedStyle(el).clipPath),
      'inset(50%)'
    );
    await original.locator('p').first().click();
    assert.equal(await copy.count(), 0, 'Ordinary click does not open actions');
    await page.locator('#feed').focus();
    await page.keyboard.press('Tab');
    assert.ok(await userKey.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Tab');
    assert.ok(await originalKey.evaluate(el => el === document.activeElement));
    assert.equal(
      await original.evaluate(el => getComputedStyle(el).outlineStyle),
      'solid'
    );
    for (const key of ['Enter', 'Space', 'Shift+F10', 'ContextMenu']) {
      await page.keyboard.press(key);
      assert.ok(await copy.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Escape');
      assert.equal(await copy.count(), 0);
      assert.ok(
        await originalKey.evaluate(el => el === document.activeElement)
      );
    }
  } else {
    await hold({duration: 50});
    assert.equal(await copy.count(), 0, 'A tap does not open actions');
    await hold({move: true});
    assert.equal(await copy.count(), 0, 'A drag does not open actions');
    await hold({duration: 100, cancel: true});
    assert.equal(
      await copy.count(),
      0,
      'A canceled press does not open actions'
    );
    await original
      .locator('.reply-copy p')
      .first()
      .evaluate(el => getSelection().selectAllChildren(el));
    await hold();
    assert.match(
      await page.evaluate(() => getSelection().toString()),
      /Laconic/
    );
    assert.equal(await copy.count(), 0, 'Text selection takes precedence');
    await heading.tap();
    await openActions();
    await screenshot('long-press-open');
    await heading.tap();
    assert.equal(await copy.count(), 0, 'Tapping outside closes actions');
    await hold({androidSelection: true, cancel: true, duration: 100});
    await copy.waitFor();
    assert.equal(await page.evaluate(() => getSelection().toString()), '');
    await heading.tap();
    assert.equal(await copy.count(), 0);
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
  await original.focus();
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
    await sentQuestion.press('Enter');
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
  if (!phone) {
    const wide = page.viewportSize();
    const correctedRow = user.filter({
      has: page.getByText(correction, {exact: true})
    });
    for (const viewport of [wide, {width: 800, height: 760}]) {
      await page.setViewportSize(viewport);
      for (const [kind, row] of [
        ['short', sentQuestion],
        ['wrapped', correctedRow]
      ]) {
        await row.scrollIntoViewIfNeeded();
        const before = await row.boundingBox();
        const gap = await row.evaluate(
          el =>
            el.nextElementSibling.getBoundingClientRect().top -
            el.getBoundingClientRect().bottom
        );
        assert.ok(gap < 44, 'The message reserves no separate action row');
        await row.hover();
        assert.equal(
          await button(row, 'Message actions').evaluate(
            el => getComputedStyle(el).clipPath
          ),
          'inset(50%)'
        );
        await screenshot(`actions-${viewport.width}-${kind}`);
        const group = row.getByRole('group', {name: 'Message actions'});
        await rightClick(row);
        await group.waitFor();
        const popup = await group.boundingBox();
        const feed = await page.locator('#feed').boundingBox();
        assert.ok(
          popup.x >= feed.x && popup.x + popup.width <= feed.x + feed.width
        );
        assert.ok(
          popup.y >= feed.y && popup.y + popup.height <= feed.y + feed.height
        );
        assert.deepEqual(await row.boundingBox(), before);
        await page.keyboard.press('Escape');
        await group.waitFor({state: 'hidden'});
      }
    }
    await page.setViewportSize(wide);
  }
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
  await userActions.waitFor({state: 'attached'});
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
  await topic.click();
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
  const chooser = await attachmentPicker(page);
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
  assert.equal(await pending.locator('.message-actions').count(), 0);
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
  await topic.click();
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
    await user.filter({hasText: followup}).locator('.message-actions').count(),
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
  if (phone) await topic.click();
  await copy.waitFor();
  const menu = original.getByRole('group', {name: 'Message actions'});
  assert.equal(await menu.count(), 0);
  await page.reload();
  await copy.waitFor();
  assert.equal(await menu.count(), 0);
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
  await heading.click();
  if (phone) await hold();
  else await rightClick(original);
  await button(menu, 'Copy').waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({state: 'hidden'});
  assert.equal(await reply.count(), 1, 'Direct Reply stays available');

  await page.unroute('**/media/file-uploads/*');
  const attachment = await attachmentPicker(page);
  await attachment.setFiles({
    name: 'layout-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Fixture')
  });
  const caption = 'Review the attached note.';
  await message.fill(caption);
  await send.click();
  const attached = user.filter({hasText: caption});
  await attached
    .getByText('Attached: layout-note.txt', {exact: true})
    .waitFor();
  await status(page, 'Ready');
  await page.reload();
  await status(page, 'Ready');
  await attached.waitFor();
  assert.equal(
    await attached.locator('.message-actions').count(),
    0,
    'A saved user attachment never acquires the editor or its target'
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
