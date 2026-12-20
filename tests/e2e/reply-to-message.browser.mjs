import assert from 'node:assert/strict';
import {
  button,
  checkBlockedReturn,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('reply-to-message', async ({context, page, screenshot}) => {
  const submissions = [],
    steering = [];
  let continued = false;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'prompt.submit') submissions.push(frame.params.text);
      if (frame.method === 'session.steer') steering.push(frame.params.text);
      if (frame.method !== 'session.transcript') return stock.send(raw);
      continued ||= Boolean(frame.params.cursor);
      stock.send(
        JSON.stringify({...frame, params: {...frame.params, limit: 1}})
      );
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
  const definition = 'Laconic means using very few words.';
  const followup = 'Use it in a sentence.';
  const original = assistant.filter({hasText: definition});
  const actions = button(original, 'Message actions'),
    reply = button(original, 'Reply');
  const phone = process.argv[2] === 'phone';
  const touch = phone ? await context.newCDPSession(page) : null;
  async function hold({move = false, select = false, duration = 650} = {}) {
    await original.scrollIntoViewIfNeeded();
    const box = await original.boundingBox();
    const start = {
      x: Math.round(box.x + box.width - 12),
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
  await message.fill(question);
  await send.click();
  await original.waitFor();
  await status(page, 'Ready');
  assert.ok(continued, 'Wings read a real older transcript page');
  const rowId = await original.getAttribute('data-id');
  const originalText = await original.locator('.reply-copy').textContent();
  assert.match(originalText, /cache\/scratch\/card\.html/);
  assert.equal(
    await user.getByRole('button').count(),
    0,
    'The user bubble has no message actions'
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
  await remove.click();
  assert.equal(await message.inputValue(), 'A draft to keep');
  assert.equal(await excerpt.isVisible(), false);
  assert.deepEqual(
    submissions,
    [question],
    'Selecting and canceling never submit'
  );

  // A selected quote is still a normal Send, even while a different turn is running.
  await message.fill('Timeline first turn, held by the fixture');
  await send.click();
  await status(page, 'Receiving reply');
  await original.scrollIntoViewIfNeeded();
  await selectReply();
  await message.fill(followup);
  assert.equal(await excerpt.textContent(), definition);
  assert.equal(await button(page, 'Steer').count(), 0);
  assert.equal(await send.isEnabled(), false);
  await checkBlockedReturn(page);
  assert.equal(submissions.length, 2);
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
    2,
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
  await send.click();
  const reject = await uploading;
  const pending = page.getByRole('article', {name: 'Unconfirmed user message'});
  assert.match(await pending.textContent(), /note\.txt/);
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
  assert.equal(submissions.length, 2);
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
  assert.deepEqual(submissions, [
    question,
    'Timeline first turn, held by the fixture',
    `Replying to an earlier assistant message:\n> ${definition}\n\n${followup}`
  ]);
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
    noSteeringOrAutosend: true
  };
});
