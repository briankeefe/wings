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

await run('topic-create', async ({context, page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const viewport = page.viewportSize();
  const topicsUrl = `${origin}/#/topics`;
  const list = page.locator('#topics');
  const editor = page.getByRole('textbox', {name: 'Topic name'});
  const sheet = page.getByRole('dialog', {name: 'New topic'});
  const start = button(page, 'New topic');
  const cancel = button(page, 'Cancel new topic');
  const create = button(page, 'Create topic');
  const search = page.getByRole('searchbox');
  const error = page.locator('#topic-error');
  const previous = button(page, 'Research notes 12');
  const activate = control => (phone ? control.tap() : control.click());
  const focused = control =>
    control.evaluate(el => el === document.activeElement);
  const scroll = () => list.evaluate(el => el.scrollTop);
  const submitted = [];
  let gate, loseAck;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    let lostId;
    browser.onMessage(async raw => {
      const {id, method, params} = JSON.parse(raw);
      if (method === 'topic.create') {
        submitted.push(params.title);
        if (loseAck) {
          lostId = id;
          loseAck = false;
        }
        if (gate) await gate.promise;
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const {id, result} = JSON.parse(raw);
      if (lostId !== undefined && id === lostId && result?.session_id) {
        browser.close();
        stock.close();
      } else browser.send(raw);
    });
  });

  await page.goto(topicsUrl);
  await previous.waitFor();
  const savedScroll = await list.evaluate(el => (el.scrollTop = 420));
  assert.ok(savedScroll > 0);
  await activate(start);
  assert.equal(await focused(editor), true);
  assert.equal(await sheet.isVisible(), phone);
  assert.equal(await create.isEnabled(), false);
  assert.equal(await editor.evaluate(el => el.matches(':focus-visible')), true);
  await editor.fill('   ');
  await editor.press('Enter');
  assert.deepEqual(submitted, []);
  assert.equal(await create.isEnabled(), false);
  const createBounds = await create.boundingBox();
  assert.ok(createBounds.width >= 44 && createBounds.height >= 44);
  if (!phone) {
    assert.equal(
      await editor.evaluate(el => Boolean(el.closest('#topics'))),
      true
    );
    const top = (await list.boundingBox()).y;
    assert.ok(createBounds.y >= top && createBounds.y <= top + 8);
    assert.ok(
      (await scroll()) > 0,
      'Inline entry does not reset a scrolled list'
    );
  }
  await editor.press('Escape');
  await editor.waitFor({state: 'hidden'});
  assert.equal(await focused(start), true);
  assert.equal(await scroll(), savedScroll);

  if (phone) {
    await activate(start);
    assert.equal(await editor.getAttribute('enterkeyhint'), 'done');
    await page.setViewportSize({width: 320, height: 520});
    const bounds = await sheet.boundingBox();
    assert.equal(bounds.width, 320);
    assert.equal(bounds.y + bounds.height, 520);
    assert.ok(bounds.height < 80);
    // Exercise a keyboard that only resizes and pans the visual viewport.
    await page.evaluate(() => {
      Object.defineProperties(visualViewport, {
        height: {configurable: true, value: 310},
        offsetTop: {configurable: true, value: 30}
      });
      visualViewport.dispatchEvent(new Event('resize'));
    });
    const raised = await sheet.boundingBox();
    assert.equal(raised.y + raised.height, 340);
    await page.evaluate(() => {
      delete visualViewport.height;
      delete visualViewport.offsetTop;
      visualViewport.dispatchEvent(new Event('scroll'));
    });
    await sheet.evaluate(el => el.requestClose());
    await editor.waitFor({state: 'hidden'});
    assert.equal(await focused(start), true);
    await page.setViewportSize(viewport);
  }

  await activate(previous);
  await status(page, 'Ready');
  const bookmark = page.url();
  await draft(page).fill('Keep this unsent chat draft.');
  if (phone) {
    await activate(button(page, 'Back to Topics'));
    await page.waitForURL(topicsUrl);
  }
  const route = page.url();
  await activate(button(page, 'Search topics'));
  await search.fill('Research notes 12');
  await activate(start);
  const resizeName = 'Keep this topic name while resizing';
  await editor.fill(resizeName);
  if (!phone) {
    assert.equal(page.url(), bookmark);
    assert.equal(
      await draft(page).inputValue(),
      'Keep this unsent chat draft.'
    );
  }
  const other = phone ? {width: 1180, height: 760} : {width: 900, height: 550};
  for (const [size, narrow] of [
    [other, !phone],
    [viewport, phone]
  ]) {
    await page.setViewportSize(size);
    await eventually(
      async () => (await sheet.isVisible()) === narrow,
      'Switch entry layout'
    );
    assert.equal(await editor.inputValue(), resizeName);
    assert.equal(await focused(editor), true);
    assert.equal(page.url(), route);
  }
  const peer = await context.newPage();
  const refreshTitle = 'Research notes 12, added elsewhere';
  await createTopic(peer, refreshTitle);
  await peer.close();
  await list.getByText(refreshTitle, {exact: true}).waitFor();
  assert.equal(await editor.inputValue(), resizeName);
  await context.setOffline(true);
  await error.getByText('Reconnect to create this topic.').waitFor();
  assert.equal(await create.isEnabled(), false);
  await context.setOffline(false);
  await eventually(
    () => create.isEnabled(),
    'Reconnect without losing the name'
  );
  assert.equal(await editor.inputValue(), resizeName);
  assert.deepEqual(submitted, []);
  await activate(cancel);
  assert.equal(await focused(start), true);
  assert.equal(await search.inputValue(), 'Research notes 12');
  await activate(button(page, 'Close topic search'));

  await activate(start);
  const invalid = 'x'.repeat(101);
  await editor.fill(invalid);
  await editor.press('Enter');
  await error
    .getByText('Use up to 100 characters and remove any control characters.')
    .waitFor();
  assert.equal(await editor.inputValue(), invalid);
  assert.equal(await focused(editor), true);
  assert.equal(page.url(), route);
  const title = 'New stock topic';
  await editor.fill(`  ${title}  `);
  gate = Promise.withResolvers();
  await editor.press('Enter');
  await eventually(() => submitted.length === 2, 'Send a corrected name');
  await editor.press('Enter');
  assert.equal(await create.isEnabled(), false);
  assert.deepEqual(submitted, [invalid, title]);
  gate.resolve();
  gate = undefined;
  await editor.waitFor({state: 'hidden'});
  await page.waitForURL(
    url => url.hash.startsWith('#/chat/') && url.href !== bookmark
  );
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), '');
  if (phone) await activate(button(page, 'Back to Topics'));
  await activate(previous);
  await status(page, 'Ready');
  assert.equal(page.url(), bookmark);
  assert.equal(await draft(page).inputValue(), 'Keep this unsent chat draft.');
  if (phone) await activate(button(page, 'Back to Topics'));

  await activate(start);
  const detached = 'Finish creation after cancel';
  await editor.fill(detached);
  gate = Promise.withResolvers();
  await activate(create);
  await eventually(() => submitted.length === 3, 'Hold the pending creation');
  await activate(cancel);
  assert.equal(await start.isEnabled(), false);
  gate.resolve();
  gate = undefined;
  await button(page, detached).waitFor();
  assert.equal(page.url(), route, 'A dismissed editor cannot take over Chat');

  await activate(start);
  const recovered = 'Recover creation after lost acknowledgement';
  await editor.fill(recovered);
  loseAck = true;
  await activate(create);
  await button(page, recovered).waitFor();
  const notice = page.getByText(
    'Topic creation wasn’t confirmed. Check Topics before trying again.'
  );
  await notice.waitFor();
  const noticeBounds = await notice.boundingBox();
  const listBounds = await list.boundingBox();
  assert.ok(noticeBounds.y >= listBounds.y);
  assert.ok(
    noticeBounds.y + noticeBounds.height <= listBounds.y + listBounds.height
  );
  assert.equal(page.url(), route);
  assert.equal(
    await list.getByRole('button', {name: recovered, exact: true}).count(),
    1
  );
  assert.deepEqual(submitted, [invalid, title, detached, recovered]);
  const reopened = await context.newPage();
  await reopened.goto(topicsUrl);
  await button(reopened, title).waitFor();
  assert.equal(await button(reopened, recovered).count(), 1);
  await screenshot('reconnected');
  return {submitted, layoutSwitched: true, previousDraftRestored: true};
});
