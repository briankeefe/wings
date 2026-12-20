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

async function checkRemoveAlignment(remove) {
  const {width, height, iconOffset, rowOffset} = await remove.evaluate(el => {
    const box = el.getBoundingClientRect();
    const icon = el.querySelector('svg')?.getBoundingClientRect();
    const row = el.parentElement.getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      iconOffset:
        icon?.width &&
        Math.hypot(
          icon.x + icon.width / 2 - box.x - box.width / 2,
          icon.y + icon.height / 2 - box.y - box.height / 2
        ),
      rowOffset: Math.abs(row.y + row.height / 2 - box.y - box.height / 2)
    };
  });
  assert.ok(
    width >= 44 && height >= 44,
    'Remove keeps a 44 × 44 CSS px target'
  );
  assert.ok(
    Number.isFinite(iconOffset) && iconOffset < 0.5,
    'Close icon is centered in Remove'
  );
  assert.ok(
    rowOffset < 0.5,
    'Remove is vertically centered in its preview row'
  );
}

const decodedFixture = images =>
  images.length === 1 &&
  images[0].complete &&
  images[0].naturalWidth === 96 &&
  images[0].naturalHeight === 64;

await run('clipboard-paste', async ({context, page, screenshot}) => {
  let uploads = 0;
  let submits = 0;
  const inputGets = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && path.startsWith('/media/uploads/'))
      uploads++;
    if (request.method() === 'GET' && path.startsWith('/media/inputs/'))
      inputGets.push(path);
  });
  page.on('websocket', ws => {
    ws.on('framesent', ({payload}) => {
      if (JSON.parse(payload).method === 'prompt.submit') submits++;
    });
  });
  await createTopic(page, 'Clipboard image check');
  const chat = page.url();
  const field = draft(page);
  const chips = page.locator('#draft-images .draft-image');
  const thumbs = chips.locator('img');
  const notice = page.locator('#notice');
  const userMessage = '#thread article[data-role=user]';
  const userMessages = page.locator(userMessage);
  const caption = 'Paste this caption';
  const key = 'Control+v';

  // Only the test writer uses Clipboard API permissions. Paste itself is a trusted keyboard event.
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin
  });
  const png = await page.evaluateHandle(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'royalblue';
    ctx.fillRect(0, 0, 96, 64);
    ctx.fillStyle = 'gold';
    ctx.fillRect(16, 16, 64, 32);
    return new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  });
  await page.evaluate(text => navigator.clipboard.writeText(text), caption);
  await field.fill('Replace this');
  await field.selectText();
  await field.press(key);
  assert.equal(await field.inputValue(), caption);
  assert.equal(await chips.count(), 0);

  await page.evaluate(
    blob => navigator.clipboard.write([new ClipboardItem({'image/png': blob})]),
    png
  );
  await field.selectText();
  await field.press(key);
  await eventually(
    () => thumbs.evaluateAll(decodedFixture),
    'Trusted browser paste should stage a decoded image preview'
  );
  assert.equal(
    await field.inputValue(),
    caption,
    'Image-only paste must not replace the selected caption'
  );
  assert.equal(await userMessages.count(), 0, 'Pasting must not send');
  assert.equal(await field.evaluate(el => el === document.activeElement), true);
  await screenshot('staged');
  const pasted = button(page, 'Remove image.png');
  const attach = button(page, 'Attach files');
  await checkRemoveAlignment(pasted);
  await attach.focus();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await pasted.evaluate(el => el.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  assert.equal(await chips.count(), 0);
  assert.equal(
    await attach.evaluate(el => el === document.activeElement),
    true
  );
  await field.press(key);
  await pasted.waitFor();

  // DataTransfer fixtures exercise payloads the OS clipboard may normalize or not expose together.
  const syntheticPaste = (options = {}) =>
    field.evaluate(
      (el, {blob, count = 1, size, text}) => {
        const data = new DataTransfer();
        for (let i = 0; i < count; i++) {
          data.items.add(
            new File(
              [size === undefined ? blob : new Uint8Array(size)],
              `synthetic-${i}.png`,
              {type: 'image/png'}
            )
          );
        }
        if (text) data.setData('text/plain', text);
        return el.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData: data,
            bubbles: true,
            cancelable: true
          })
        );
      },
      {blob: png, ...options}
    );
  assert.equal(
    await syntheticPaste({text: 'mixed text'}),
    true,
    'Mixed paste must leave native text insertion enabled'
  );
  assert.equal(
    await thumbs.count(),
    2,
    'Mixed paste should also stage the actual image File'
  );
  await button(page, 'Remove synthetic-0.png').click();
  assert.equal(
    await syntheticPaste(),
    true,
    'A paste outside the focused message field must not be handled'
  );
  assert.equal(await thumbs.count(), 1);

  await field.focus();
  await syntheticPaste({count: 3});
  assert.equal(await notice.textContent(), 'Choose up to 3 attachments.');
  assert.equal(await thumbs.count(), 1);
  await syntheticPaste({size: 5 * 1024 * 1024 + 1});
  assert.match(await notice.textContent(), /up to 5 MiB per image/);
  assert.equal(await thumbs.count(), 1);

  const pickerEvent = page.waitForEvent('filechooser');
  await attach.click();
  const bytes = await png.evaluate(async blob => [
    ...new Uint8Array(await blob.arrayBuffer())
  ]);
  await (
    await pickerEvent
  ).setFiles({
    name: 'picker.png',
    mimeType: 'image/png',
    buffer: Buffer.from(bytes)
  });
  const picked = button(page, 'Remove picker.png');
  await eventually(
    () =>
      thumbs.evaluateAll(
        images => images.length === 2 && images[1].naturalWidth === 96
      ),
    'File picker should stage a decoded image preview'
  );
  await checkRemoveAlignment(picked);
  if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches))
    await picked.tap();
  else await picked.click();
  assert.equal(await picked.count(), 0);
  assert.equal(
    await pasted.evaluate(el => el === document.activeElement),
    true
  );
  assert.equal(await thumbs.count(), 1);

  await createTopic(page, 'Other clipboard topic');
  const otherChat = page.url();
  assert.equal(await chips.count(), 0);
  assert.equal(await field.inputValue(), '');
  await page.goto(chat);
  await status(page, 'Ready');
  assert.equal(await field.inputValue(), caption);
  assert.equal(await thumbs.count(), 1);

  const upload = '**/media/uploads/**';
  await page.route(upload, route => route.fulfill({status: 413}));
  await button(page, 'Send').click();
  await eventually(
    async () => (await notice.textContent()).includes('Your draft is intact'),
    'Rejected image upload should keep the draft'
  );
  assert.equal(await field.inputValue(), caption);
  assert.equal(await thumbs.count(), 1);
  await eventually(
    () => thumbs.evaluateAll(decodedFixture),
    'The restored draft should decode the original image after rejection'
  );
  assert.equal(uploads, 1, 'Rejection must not automatically retry the upload');
  assert.equal(submits, 0, 'A rejected upload must not submit a prompt');
  assert.equal(await userMessages.count(), 0);
  const feed = page.getByRole('region', {name: 'Message history'});
  assert.equal(
    await feed.evaluate(el => el.scrollHeight - el.clientHeight),
    0,
    'A failed Send leaves no scroll room in an empty chat'
  );
  await page.unroute(upload);

  let heldUpload;
  await page.route(
    upload,
    route => {
      heldUpload = route;
    },
    {times: 1}
  );
  await field.focus();
  await button(page, 'Send').click();
  await eventually(
    () => heldUpload,
    'The explicit retry must reach the upload'
  );
  assert.equal(heldUpload.request().method(), 'POST');
  const captioned = userMessages.first();
  const pendingImage = captioned.locator('img');
  await pendingImage.waitFor({state: 'visible'});
  await eventually(
    () => pendingImage.evaluateAll(decodedFixture),
    'The outgoing message should display the decoded image before upload'
  );
  assert.match(
    await pendingImage.evaluate(img => img.currentSrc),
    /^(blob|data):/
  );
  assert.equal(await userMessages.count(), 1);
  assert.equal(
    await captioned.textContent(),
    caption,
    'The outgoing bubble shows only the caption alongside the image'
  );
  assert.equal(await chips.count(), 0);
  assert.equal(await field.inputValue(), '');
  assert.equal(
    await field.evaluate(el => el === document.activeElement),
    true,
    'Send keeps composer focus while uploading'
  );
  await page.goto(otherChat);
  await status(page, 'Ready');
  assert.equal(await userMessages.count(), 0);
  await page.goto(chat);
  await status(page, 'Sending…');
  await eventually(
    () => pendingImage.evaluateAll(decodedFixture),
    'Returning during upload should restore the same pending image'
  );
  assert.equal(submits, 0, 'No prompt may be submitted while upload is held');
  assert.deepEqual(inputGets, [], 'The pending image must not be downloaded');
  const [receipt] = await Promise.all([
    page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        /\/media\/uploads\//.test(response.url())
    ),
    heldUpload.continue()
  ]);
  assert.equal(receipt.ok(), true);
  await page
    .getByText('Model received image and caption.', {exact: true})
    .waitFor();
  await eventually(
    () => userMessages.locator('img').evaluateAll(decodedFixture),
    'The persisted user message should display its image'
  );
  assert.equal(await chips.count(), 0);
  assert.equal(await field.inputValue(), '');
  await status(page, 'Ready');
  assert.equal(await userMessages.count(), 1);
  assert.equal(uploads, 2, 'The retry uploads exactly once');
  assert.equal(submits, 1, 'The caption and image are submitted once');
  assert.deepEqual(inputGets, [], 'The sent preview must not be downloaded');
  await page.evaluate(
    blob => navigator.clipboard.write([new ClipboardItem({'image/png': blob})]),
    png
  );
  await field.press(key);
  await pasted.waitFor();
  if (process.argv[2] === 'phone') await button(page, 'Send').tap();
  else await field.press('Enter');
  const imageOnly = userMessages.nth(1);
  await status(page, 'Ready');
  await eventually(
    () => imageOnly.locator('img').evaluateAll(decodedFixture),
    'The image-only send is decoded'
  );
  assert.equal(
    await imageOnly.textContent(),
    '',
    'An image-only Send needs no text to anchor'
  );
  await eventually(
    () =>
      imageOnly.evaluate(
        row =>
          Math.abs(
            row.getBoundingClientRect().top -
              row.closest('#feed').getBoundingClientRect().top -
              8
          ) <= 1
      ),
    'Attachment acknowledgement and decoding must keep the sent image at the top'
  );
  assert.equal(
    await field.evaluate(el => el === document.activeElement),
    true,
    'An image-only Send keeps composer focus after acknowledgement'
  );
  assert.equal(await userMessages.count(), 2);
  assert.equal(uploads, 3, 'The image-only send uploads exactly once');
  assert.equal(submits, 2, 'The image-only prompt is submitted once');
  assert.deepEqual(
    inputGets,
    [],
    'Neither sent image is downloaded by its sender'
  );

  const peer = await context.newPage();
  try {
    await peer.goto(chat);
    await status(peer, 'Ready');
    const peerMessages = peer.locator(userMessage);
    for (const row of [peerMessages.first(), peerMessages.nth(1)]) {
      const image = row.locator('img');
      await eventually(
        () => image.evaluateAll(decodedFixture),
        'A fresh page should decode exactly one persisted image per message'
      );
      assert.match(
        await image.evaluate(img => new URL(img.currentSrc).pathname),
        /^\/media\/inputs\//,
        'A fresh page uses the persisted stock media URL'
      );
    }
    assert.equal(await peerMessages.count(), 2);
    await draft(peer).fill('Sent from another client');
    if (process.argv[2] === 'phone') await button(peer, 'Send').tap();
    else await draft(peer).press('Enter');
    const remote = userMessages.getByText('Sent from another client', {
      exact: true
    });
    await remote.waitFor();
    await eventually(
      () =>
        feed.evaluate(el => {
          const naturalHeight = Math.max(
            el.clientHeight,
            el.querySelector('#thread').offsetHeight
          );
          return (
            Math.abs(el.scrollHeight - naturalHeight) <= 1 &&
            el.scrollHeight - el.clientHeight - el.scrollTop <= 1
          );
        }),
      'An external Send restores ordinary bottom following without inheriting the local spacer'
    );
  } finally {
    await peer.close();
  }
  return {
    clipboard: 'Trusted Chromium Ctrl+V for PNG and text',
    synthetic: 'mixed, focus and limits',
    remove:
      'Centered 44 px targets for clipboard and picker images; keyboard and pointer removal restore focus',
    send: 'Rejected upload restored a decoded draft; retry showed the image before upload, delivered it to stock Hermes, and reused it without a download; a fresh page decoded both persisted images'
  };
});
