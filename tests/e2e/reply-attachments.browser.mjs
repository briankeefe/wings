import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
  button,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('reply-attachments', async ({context, page, screenshot}) => {
  const remoteRequests = [];
  let variantProof, firstSubmit, firstReceipt;
  let refreshReceipt;
  const readEvents = new Map();
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const {method, params} = JSON.parse(raw);
      if (method === 'topic.read') readEvents.set(params.event, performance.now());
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const result = JSON.parse(raw).result?.result;
      if (refreshReceipt && result?.final_response === 'The survey is unchanged.') {
        refreshReceipt.heldAt ??= performance.now();
        refreshReceipt.row ??= result.persisted_turn.final_assistant_row_id;
        void refreshReceipt.promise.then(() => browser.send(raw));
      } else browser.send(raw);
    });
  });
  page.on('websocket', ws => {
    ws.on('framesent', ({payload}) => {
      const frame = JSON.parse(payload);
      if (frame.method === 'prompt.submit') firstSubmit ??= frame;
    });
    ws.on('framereceived', ({payload}) => {
      const frame = JSON.parse(payload);
      if (frame.id === firstSubmit?.id && frame.result?.admission_id)
        firstReceipt ??= frame.result;
      const result = frame.result?.result;
      if (result?.final_response?.startsWith('Color variants:'))
        variantProof = result;
    });
  });
  page.on('request', request => {
    if (new URL(request.url()).hostname === 'example.invalid')
      remoteRequests.push(request.url());
  });
  await createTopic(page, 'Reply attachments');
  const send = async (prompt, reply) => {
    await draft(page).fill(prompt);
    await button(page, 'Send').click();
    const answer = page
      .getByRole('article', {name: 'Assistant'})
      .filter({hasText: reply});
    await answer.waitFor();
    await status(page, 'Ready');
    return answer;
  };

  await send('Hello from the fixture', 'Hello! How can I help?');
  assert.equal(
    await page.getByRole('article', {name: 'User'}).last().innerText(),
    'Hello from the fixture'
  );
  assert.ok(firstSubmit && firstReceipt, 'Missing the original admission');
  // A lost response can be retried on a newly authenticated socket after the
  // first turn has already written its note to replay.
  const replay = await page.evaluate(async submit => {
    const {ticket} = await (
      await fetch('/api/auth/ws-ticket', {method: 'POST'})
    ).json();
    const socket = new WebSocket('/api/ws?native_dial=browser', [
      'hermes-gateway-v1',
      `hermes-gateway-ticket.${ticket}`
    ]);
    let id = 0;
    const call = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const request = `retry-${++id}`;
        socket.addEventListener(
          'close',
          () => reject(new Error(`Socket closed during ${method}`)),
          {once: true}
        );
        const receive = ({data}) => {
          const frame = JSON.parse(data);
          if (frame.id !== request) return;
          socket.removeEventListener('message', receive);
          if (frame.error) reject(new Error(JSON.stringify(frame.error)));
          else resolve(frame.result);
        };
        socket.addEventListener('message', receive);
        socket.send(
          JSON.stringify({jsonrpc: '2.0', id: request, method, params})
        );
      });
    try {
      await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });
      await call('runtime.describe');
      await call('topic.list');
      await call('topic.history', {session_id: submit.topic_id});
      await call('session.resume', {
        session_id: submit.session_id,
        omit_messages: true
      });
      return await call('prompt.submit', submit);
    } finally {
      socket.close();
    }
  }, firstSubmit.params);
  assert.equal(replay.admission_id, firstReceipt.admission_id);

  const preview = await send(
    'Try a Desktop preview',
    'Desktop preview attempt.'
  );
  const raw = await preview.innerText();
  assert.match(
    raw,
    /::preview\{file="[^"]+\/cache\/scratch\/example-preview\.html"\}/
  );
  assert.equal(await preview.locator('iframe,img,a').count(), 0);
  assert.equal(
    (
      await context.request.get(`${origin}/api/files/download`, {
        params: {path: /file="([^"]+)"/.exec(raw)[1]}
      })
    ).status(),
    404
  );

  const answer = await send(
    'Show the full-resolution PNG',
    'Full-resolution PNG.'
  );
  assert.equal(
    await page.getByRole('article', {name: 'User'}).last().innerText(),
    'Show the full-resolution PNG'
  );

  // A separate signed-in sender introduces a real stock reply and receipt
  // while this Chat remains mounted with its hydrated image.
  const imageBefore = answer.getByRole('img', {name: 'fixture.png', exact: true});
  await eventually(() => imageBefore.evaluate(el => el.naturalWidth === 640), 'Prior PNG decoded');
  const originalImage = await imageBefore.elementHandle();
  const originalSrc = await imageBefore.getAttribute('src');
  await screenshot('refresh-before');
  const held = (refreshReceipt = Promise.withResolvers());
  const {cookies} = await context.storageState();
  const senderContext = await context.browser().newContext({storageState: {cookies, origins: []}});
  let refreshEvidence;
  try {
    const sender = await senderContext.newPage();
    await sender.routeWebSocket('**/api/ws?*', browser => {
      const stock = browser.connectToServer();
      browser.onMessage(raw => {
        if (JSON.parse(raw).method !== 'topic.read') stock.send(raw);
      });
    });
    await sender.goto(page.url());
    await status(sender, 'Ready');
    await draft(sender).fill('Check the attached survey');
    await page.bringToFront();
    await button(sender, 'Send').click();
    await page.bringToFront();
    await eventually(() => held.row, 'New stock terminal prompt receipt was held');
    const incoming = page.locator(`#thread article[data-id="${held.row}"]`);
    await incoming.waitFor();
    const event = `reply:${held.row}`;
    await eventually(() => readEvents.has(event), 'New exact reply read before receipt release');
    await incoming.evaluate(el =>
      Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {})))
    );
    const controls = await page.evaluate(() =>
      ['search', 'files'].every(id => !document.getElementById(id).disabled)
    );
    const imageKept = await imageBefore.count() === 1 &&
      await imageBefore.evaluate((el, original) => el === original && el.naturalWidth === 640, originalImage);
    await screenshot('refresh-while-receipt-held');
    const baseline = process.env.CHANNELS_ATTACH_REFRESH_BEFORE === '1';
    assert.equal(imageKept, !baseline, 'The prior decoded image stays in its original DOM node');
    assert.equal(controls, !baseline, 'Prior Search and Files remain available');
    const y = (await incoming.boundingBox()).y;
    const beforeImageY = imageKept ? (await imageBefore.boundingBox()).y : null;
    refreshEvidence = {
      priorImageKept: imageKept,
      priorControlsEnabled: controls,
      receiptHeldBeforeReadMs: Math.round(readEvents.get(event) - held.heldAt),
      readBeforeReceiptReleaseMs: Math.round(performance.now() - readEvents.get(event))
    };
    held.resolve();
    await status(page, 'Ready');
    if (!baseline) {
      assert.equal(await imageBefore.getAttribute('src'), originalSrc);
      assert.equal(await imageBefore.evaluate((el, original) => el === original, originalImage), true);
      refreshEvidence.settlementShiftPx = (await incoming.boundingBox()).y - y;
      assert.ok(Math.abs(refreshEvidence.settlementShiftPx) <= 1, 'Receipt settlement does not move the timeline');
      refreshEvidence.imageShiftPx = (await imageBefore.boundingBox()).y - beforeImageY;
      assert.ok(Math.abs(refreshEvidence.imageShiftPx) <= 1, 'The existing image keeps its position');
    }
  } finally {
    held.resolve();
    refreshReceipt = undefined;
    await senderContext.close();
    await page.bringToFront();
  }
  const jpeg = await send('Show the reply JPEGs', 'Full-resolution JPEGs.');
  const product = await send('Show me the product photo', 'Product photo.');
  assert.equal(
    await page.getByRole('article', {name: 'User'}).last().innerText(),
    'Show me the product photo'
  );
  const other = await send('Show the other attachments', 'Other attachments.');
  const view = (reply, name) => reply.getByRole('img', {name, exact: true});
  const decoded = image =>
    image.evaluate(
      node => node.naturalWidth === 640 && node.naturalHeight === 240
    );

  // Stock marks turns with an in-flight steer as partial even when the final row is committed.
  await draft(page).fill('Show the color variants');
  await button(page, 'Send').click();
  await status(page, 'Receiving reply');
  await draft(page).fill('Include both colors');
  await button(page, 'Steer').click();
  await eventually(
    async () => (await draft(page).inputValue()) === '',
    'Steer did not settle'
  );
  assert.equal(
    (
      await fetch(`${process.env.CHANNELS_TEST_MODEL}/release-tool`, {
        method: 'POST'
      })
    ).status,
    204
  );
  const variants = page
    .getByRole('article', {name: 'Assistant'})
    .filter({hasText: 'Color variants: Indigo and Peach.'});
  await variants.waitFor();
  await eventually(
    () => variantProof,
    'No stock receipt for the color variants'
  );
  const {persisted_turn: proof, final_response: markers} = variantProof;
  assert.equal([...markers.matchAll(/^MEDIA:/gm)].length, 2);
  assert.equal(proof.complete, false);
  assert.equal(proof.row_ids[0], proof.user_row_id);
  assert.equal(proof.row_ids.at(-1), proof.final_assistant_row_id);
  await eventually(
    async () => (await variants.getByRole('img').count()) === 2,
    'Stock committed both markers, but the two color variants did not render'
  );

  for (const [reply, name, source, mime] of [
    [answer, 'fixture.png', 'fixture.png', 'image/png'],
    [jpeg, 'fixture.jpg', 'fixture.jpg', 'image/jpeg'],
    [jpeg, 'fixture.JPEG', 'fixture.jpg', 'image/jpeg'],
    [product, 'fixture.JPEG', 'fixture.jpg', 'image/jpeg'],
    [variants, 'indigo.png', 'fixture.png', 'image/png'],
    [variants, 'peach.jpg', 'fixture.jpg', 'image/jpeg']
  ]) {
    assert.doesNotMatch(await reply.innerText(), /MEDIA:|\/cache\/generated\//);
    const image = view(reply, name);
    await image.scrollIntoViewIfNeeded();
    await eventually(
      () => decoded(image),
      `Verified ${name} did not decode inline at full resolution`
    );
    const url = new URL(await image.getAttribute('src'), origin);
    assert.match(url.pathname, /^\/media\/outputs\/[a-f0-9]{64}\//);
    const response = await context.request.get(url.href);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['content-type'], mime);
    assert.match(response.headers()['content-disposition'], /^attachment;/);
    const downloadLink = reply.getByRole('link', {
      name: `Download ${name}`,
      exact: true
    });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      downloadLink.click()
    ]);
    assert.equal(download.suggestedFilename(), name);
    assert.deepEqual(
      await readFile(await download.path()),
      await readFile(join(process.env.CHANNELS_TEST_ARTIFACTS, source))
    );
  }

  assert.equal(await other.locator('img,iframe').count(), 0);
  const notes = other.getByRole('link', {name: 'notes.txt', exact: true});
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    notes.click()
  ]);
  assert.equal(download.suggestedFilename(), 'notes.txt');
  assert.equal(
    await readFile(await download.path(), 'utf8'),
    'Synthetic notes\n'
  );
  const link = other.getByRole('link', {name: 'Ordinary link', exact: true});
  assert.equal(
    await link.getAttribute('href'),
    'https://example.invalid/example.jpg'
  );
  assert.equal(await link.getAttribute('download'), null);
  assert.deepEqual(remoteRequests, []);

  const url = new URL(
    await view(variants, 'peach.jpg').getAttribute('src'),
    origin
  );
  const anon = await context.browser().newContext();
  try {
    assert.equal((await anon.request.get(url.href)).status(), 401);
  } finally {
    await anon.close();
  }

  await page.reload();
  for (const [reply, name] of [
    [answer, 'fixture.png'],
    [jpeg, 'fixture.jpg'],
    [jpeg, 'fixture.JPEG'],
    [variants, 'indigo.png'],
    [variants, 'peach.jpg']
  ]) {
    const image = view(reply, name);
    await image.scrollIntoViewIfNeeded();
    await eventually(
      () => decoded(image),
      `${name} did not reappear after reloading persisted history`
    );
  }
  const image = view(jpeg, 'fixture.jpg');
  await image.scrollIntoViewIfNeeded();
  await screenshot('verified-jpeg');
  await image.click();
  const dialog = page.getByRole('dialog', {name: 'Image preview'});
  await dialog.getByRole('img', {name: 'fixture.jpg'}).waitFor();
  await button(dialog, 'Back').click();

  const files = button(page, 'Files');
  if (!(await files.isVisible())) await button(page, 'Topic actions').click();
  await files.click();
  await button(
    page.locator('.attachment-item').filter({hasText: 'peach.jpg'}),
    'Jump to message'
  ).click();
  await eventually(
    () => variants.evaluate(node => node === document.activeElement),
    'Files did not jump to the producing reply'
  );
  return {
    inline:
      'PNG and both JPEG extensions, 640 × 240, including two on a partial turn',
    downloads: 'original names and bytes',
    signedOut: 401,
    reload: true,
    preview: true,
    filesJump: true,
    stagedRefresh: refreshEvidence,
    otherLinksUnchanged: true
  };
});
