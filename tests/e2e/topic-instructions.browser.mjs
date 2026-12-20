import assert from 'node:assert/strict';
import {
  button,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('topic-instructions', async ({context, page, screenshot}) => {
  const alpha = 'Private guidance alpha';
  const beta = 'Private guidance beta';
  const literal =
    'Topic instructions:\nLiteral syntax example\n\nMessage:\nKeep  these spaces.\n\n--- Attached Context ---\nTyped by the operator.';
  const caption = 'Timeline first turn: a quiet photo';
  const mixedCaption = 'Photo with framing notes.';
  const guidanceReply = 'Fixture saw topic guidance.';
  const users = page.getByRole('article', {name: 'User', exact: true});
  const assistant = page.getByRole('article', {name: 'Assistant'});
  const body = row => row.locator('p:not(.file-note)').allTextContents();
  const image = row => row.locator('img');
  const send = async (text, reply) => {
    const next = assistant.nth(await assistant.count());
    await draft(page).fill(text);
    await button(page, 'Send').click();
    await next.getByText(reply, {exact: true}).waitFor();
    await status(page, 'Ready');
  };
  const saveInstructions = async value => {
    await button(page, 'Topic actions').click();
    await button(page, 'Topic settings').click();
    await page.getByRole('textbox', {name: 'Instructions'}).fill(value);
    await page.locator('#topic-settings-back').click();
    await page.getByText('Changes saved.', {exact: true}).waitFor();
    await status(page, 'Ready');
  };
  const attach = async (...files) => {
    const picker = page.waitForEvent('filechooser');
    await button(page, 'Attach files').click();
    await (await picker).setFiles(files);
  };
  const checkImage = row =>
    eventually(
      () => image(row).evaluateAll(imgs => imgs[0]?.naturalWidth === 96),
      'The submitted image decodes'
    );
  const offset = row =>
    row.evaluate(el => ({
      row:
        el.getBoundingClientRect().top -
        el.closest('#feed').getBoundingClientRect().top,
      photo:
        el.querySelector('img').getBoundingClientRect().top -
        el.getBoundingClientRect().top
    }));

  await page.emulateMedia({reducedMotion: 'reduce'});
  await createTopic(page, 'Quiet topic guidance');
  await send(literal, 'Fixture reply');
  assert.deepEqual(await body(users.nth(0)), [literal]);
  await saveInstructions(`${alpha} 🔍\n\nMessage:\nInstruction text`);
  await send(literal, guidanceReply);
  assert.deepEqual(await body(users.nth(1)), [literal]);
  await saveInstructions(beta);

  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 64;
    const paint = canvas.getContext('2d');
    paint.fillStyle = 'royalblue';
    paint.fillRect(0, 0, 96, 64);
    paint.fillStyle = 'gold';
    paint.fillRect(16, 16, 64, 32);
    return canvas.toDataURL().split(',')[1];
  });
  const photo = {
    name: 'framing.png',
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64')
  };
  const notes = {
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Synthetic notes')
  };
  await attach(photo);
  await draft(page).fill(caption);
  await button(page, 'Send').click();
  const outgoing = page.getByRole('article', {
    name: 'Unconfirmed user message'
  });
  await checkImage(outgoing);
  await eventually(
    async () => Math.abs((await offset(outgoing)).row - 8) <= 1,
    'Pending row is anchored'
  );
  const pendingOffset = await offset(outgoing);
  await screenshot('pending-photo');
  await status(page, 'Receiving reply');
  assert.equal(
    (
      await context.request.post(`${process.env.CHANNELS_TEST_MODEL}/release`)
    ).status(),
    204
  );
  await assistant.nth(2).getByText(guidanceReply, {exact: true}).waitFor();
  await status(page, 'Ready');
  const savedPhoto = users.nth(2);
  await checkImage(savedPhoto);
  assert.deepEqual(await body(savedPhoto), [caption]);
  const savedOffset = await offset(savedPhoto);
  assert.ok(
    Math.abs(savedOffset.row - 8) <= 1,
    `Saved row inset: ${savedOffset.row}`
  );
  assert.ok(
    Math.abs(savedOffset.photo - pendingOffset.photo) <= 1,
    'The image does not move below hidden guidance'
  );
  await screenshot('saved-photo');

  await attach(photo, notes);
  await draft(page).fill(mixedCaption);
  await button(page, 'Send').click();
  await users.nth(3).waitFor();
  await status(page, 'Ready');
  await checkImage(users.nth(3));
  const [mixedText] = await body(users.nth(3));
  assert.equal(
    mixedText.split('\n\n--- Attached Context ---\n')[0],
    mixedCaption
  );
  assert.equal(
    await users.nth(3).locator('.file-note').textContent(),
    'Attached: notes.txt'
  );

  await attach(notes);
  await button(page, 'Send').click();
  await users.nth(4).waitFor();
  await status(page, 'Ready');
  const [fileContext] = await body(users.nth(4));
  assert.match(fileContext, /^\n\n--- Attached Context ---\n/);
  assert.match(fileContext, /Synthetic notes/);
  assert.equal(
    await users.nth(4).locator('.file-note').textContent(),
    'Attached: notes.txt'
  );

  await attach(photo);
  await button(page, 'Send').click();
  await users.nth(5).waitFor();
  await status(page, 'Ready');
  assert.deepEqual(await body(users.nth(5)), []);

  const quotedReply = assistant.nth(2);
  await button(quotedReply, 'Message actions').press('Enter');
  await button(quotedReply, 'Reply').click();
  const followup = 'Keep this reply context.';
  await send(followup, guidanceReply);
  const quotedText = `Replying to an earlier assistant message:\n> ${guidanceReply}\n\n${followup}`;
  assert.deepEqual(await body(users.nth(6)), [quotedText]);

  await page.reload();
  await status(page, 'Ready');
  const savedBodies = await users
    .locator('p:not(.file-note)')
    .allTextContents();
  assert.deepEqual(savedBodies, [
    literal,
    literal,
    caption,
    mixedText,
    fileContext,
    quotedText
  ]);
  for (const row of [users.nth(2), users.nth(3), users.nth(5)]) {
    await checkImage(row);
    assert.match(await image(row).getAttribute('src'), /\/media\/inputs\//);
  }
  assert.deepEqual(await users.locator('.file-note').allTextContents(), [
    'Attached: notes.txt',
    'Attached: notes.txt'
  ]);
  await screenshot('reloaded');

  await button(page, 'Search').click();
  const query = page.getByRole('searchbox', {
    name: 'Search messages in this topic'
  });
  const search = async (text, count) => {
    await query.fill(text);
    await query.press('Enter');
    await eventually(
      async () => (await page.locator('#work-status').textContent()) === count,
      `Search for ${text}: ${count}`
    );
  };
  await search(alpha, '0 matches');
  await search(beta, '0 matches');
  await search('quiet photo', '1 match');
  await search('Topic instructions:', '2 matches');
  await screenshot('literal-search-results');
  await button(page, 'Back to chat').click();
  if (await button(page, 'Back to Topics').isVisible())
    await button(page, 'Back to Topics').click();
  await button(page, 'Search topics').click();
  const filter = page.getByRole('searchbox', {name: /Search topics/});
  const recent = page.getByRole('region', {name: 'Recent messages'});
  for (const guidance of [alpha, beta]) {
    await filter.fill(guidance);
    assert.equal(await recent.isVisible(), false);
  }
  await filter.fill('Literal syntax example');
  await eventually(
    async () => (await recent.getByRole('button').count()) === 2,
    'Verified literal messages are searchable even when excluded from disk'
  );
  await screenshot('recent-literal');
  return {pendingOffset, savedOffset, savedBodies};
});
