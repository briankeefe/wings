import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {
  button,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

const north =
  'Download the illustrated field guide for the northern observatory';
const south =
  'Download the illustrated field guide for the southern observatory';
const northURL = 'https://example.invalid/north/field-guide?format=pdf';
const southURL = 'https://example.invalid/south/field-guide?format=pdf';
const expected = `[${north}](${northURL})\n\n[${south}](${southURL})`;

await run('link-reply-actions', async ({context, page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const feed = page.getByRole('region', {name: 'Message history'});
  const earlier = page
    .getByRole('article', {name: 'Assistant', exact: true})
    .filter({hasText: 'Earlier observations.'});
  const earlierActions = earlier.locator('.message-actions');
  const submissions = [];
  let gate;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    let binding;
    browser.onMessage(raw => {
      const request = JSON.parse(raw);
      if (request.method === 'prompt.submit')
        submissions.push(request.params.text);
      if (gate && request.method === 'topic.history') binding = request.id;
      stock.send(raw);
    });
    stock.onMessage(async raw => {
      if (gate && binding !== undefined && JSON.parse(raw).id === binding)
        await gate.promise;
      browser.send(raw);
    });
  });
  await createTopic(page, 'Field guides');
  await draft(page).fill('Show earlier observations');
  await button(page, 'Send').click();
  await earlier.getByText('Earlier observations.', {exact: true}).waitFor();
  await status(page, 'Ready');

  // Hold stock validation to compare the same text at the tail before and after settlement.
  const prose = earlier.locator('.reply-copy');
  await page.evaluate(() => document.fonts.ready);
  gate = Promise.withResolvers();
  await page.goto(new URL('#/topics', page.url()).href);
  await button(page, 'Field guides').click();
  await prose.waitFor();
  assert.equal(await earlierActions.count(), 0);
  const cached = await prose.boundingBox();
  await screenshot('cached-plain-reply');
  gate.resolve();
  gate = undefined;
  await status(page, 'Ready');
  const settled = await prose.boundingBox();
  const warmShift = Math.abs(settled.y - cached.y);
  assert.ok(warmShift <= 1, `The plain reply moved ${warmShift}px`);
  assert.ok(
    Math.abs((await earlier.boundingBox()).height - settled.height) <= 1
  );
  assert.equal(await button(earlier, 'Copy').count(), 0);
  await screenshot('settled-plain-reply');

  await draft(page).fill('Show the links');
  await button(page, 'Send').click();
  const bookmark = page.url();
  const last = page
    .getByRole('article', {name: 'Assistant', exact: true})
    .last();
  const link = last.getByRole('link', {name: north});
  await link.waitFor();
  await status(page, 'Ready');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const touchHolds = [];
  const notes = 'An older field note.\n'.repeat(40);
  const plain = `Earlier observations.\n\n${notes}`.trimEnd();
  const targeted = `${notes.slice(0, 500).trimEnd()}…`;
  const touch = phone ? await context.newCDPSession(page) : null;
  const holdAt = async press => {
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [press]
    });
    await delay(650);
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: []
    });
  };
  {
    // Exercise both vertical edges with the end of the long reply offscreen.
    const viewport = page.viewportSize();
    if (phone) await page.setViewportSize({width: 360, height: 540});
    await earlier
      .getByText('Earlier observations.', {exact: true})
      .evaluate(el => el.scrollIntoView({block: 'start'}));
    if (phone) {
      const frame = await feed.boundingBox();
      const before = await feed.evaluate(el => el.scrollTop);
      const x = Math.round(frame.x + frame.width / 2);
      const y = Math.round(frame.y + frame.height / 2);
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{x, y}]
      });
      for (const distance of [35, 70, 120, 170]) {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{x, y: y - distance}]
        });
        await delay(40);
      }
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: []
      });
      await eventually(
        async () => (await feed.evaluate(el => el.scrollTop)) > before + 20,
        'A real swipe scrolls the feed'
      );
      assert.equal(await button(earlier, 'Copy').count(), 0);
      await earlier
        .locator('p')
        .first()
        .evaluate(el => el.scrollIntoView({block: 'start'}));
    }
    const scroll = () => feed.evaluate(el => el.scrollTop);
    const hold = async edge => {
      const frame = await feed.boundingBox();
      const body = await prose.boundingBox();
      const press = {
        x: Math.round(body.x + body.width - 8),
        y: Math.round(frame.y + (edge === 'top' ? 76 : frame.height - 30))
      };
      assert.ok(
        await prose.evaluate(
          (el, {x, y}) => el.contains(document.elementFromPoint(x, y)),
          press
        ),
        'The press lands on visible prose'
      );
      const row = await earlier.boundingBox();
      assert.ok(row.y + row.height > frame.y + frame.height);
      const before = await scroll();
      if (phone) await holdAt(press);
      else await page.mouse.click(press.x, press.y, {button: 'right'});
      const group = earlier.getByRole('group', {name: 'Message actions'});
      await group.waitFor();
      const popup = await group.boundingBox();
      assert.ok(popup.width >= 100, 'Action labels fit on one line');
      assert.ok(
        popup.x >= frame.x && popup.x + popup.width <= frame.x + frame.width
      );
      assert.ok(
        popup.y >= frame.y && popup.y + popup.height <= frame.y + frame.height
      );
      assert.ok(press.x >= popup.x && press.x <= popup.x + popup.width);
      const gap =
        edge === 'top' ? popup.y - press.y : press.y - popup.y - popup.height;
      assert.ok(gap >= 0 && gap <= 10, 'The popup opens adjacent to the press');
      for (const label of ['Copy', 'Reply']) {
        const target = await button(group, label).boundingBox();
        assert.ok(target.width >= 44 && target.height >= 44);
      }
      const openScrollShift = (await scroll()) - before;
      touchHolds.push({edge, press, popup, openScrollShift});
      assert.ok(Math.abs(openScrollShift) <= 1);
      await screenshot(`hold-${edge}`);
      return before;
    };
    const beforeCopy = await hold('top');
    if (phone) await button(earlier, 'Copy').tap();
    else await button(earlier, 'Copy').click();
    await earlier
      .getByRole('status')
      .filter({hasText: /^Copied$/})
      .waitFor();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      plain
    );
    assert.ok(Math.abs((await scroll()) - beforeCopy) <= 1);
    const beforeReply = await hold('bottom');
    if (phone) await button(earlier, 'Reply').tap();
    else await button(earlier, 'Reply').click();
    assert.equal(
      await page.locator('#reply-excerpt').textContent(),
      phone ? targeted : `${plain.slice(0, 500).trimEnd()}…`
    );
    assert.ok(await draft(page).evaluate(el => el === document.activeElement));
    assert.ok(Math.abs((await scroll()) - beforeReply) <= 1);
    await button(page, 'Remove reply quote').click();
    if (phone) await page.setViewportSize(viewport);
  }
  // Reopen the settled conversation without the send anchor.
  await page.reload();
  assert.equal(page.url(), bookmark);
  await link.waitFor();
  const composer = page.locator('.composer');
  await eventually(
    () =>
      feed.evaluate(
        el =>
          el.scrollTop > 0 &&
          el.scrollHeight - el.clientHeight - el.scrollTop <= 1
      ),
    'A scrollable transcript opens at the last reply'
  );
  const group = last.getByRole('group', {name: 'Message actions'});
  const copy = button(last, 'Copy');
  const reply = button(last, 'Reply');
  assert.equal(await copy.count(), 0);
  if (phone)
    assert.ok(await link.evaluate(el => el.getClientRects().length > 1));
  const before = await last.boundingBox();
  const scroll = await feed.evaluate(el => el.scrollTop);
  if (!phone) await last.hover();
  assert.equal(
    await button(last, 'Message actions').evaluate(
      el => getComputedStyle(el).clipPath
    ),
    'inset(50%)'
  );
  assert.deepEqual(await last.boundingBox(), before);
  assert.equal(await feed.evaluate(el => el.scrollTop), scroll);
  await screenshot('settled');

  await context.route(northURL, route =>
    route.fulfill({body: 'Northern field guide'})
  );
  const [destination] = await Promise.all([
    page.waitForEvent('popup'),
    phone ? link.tap() : link.click()
  ]);
  assert.equal(destination.url(), northURL);
  await destination.getByText('Northern field guide', {exact: true}).waitFor();
  await destination.close();
  assert.equal(await copy.count(), 0, 'Link activation does not open actions');
  async function nativeContext(target) {
    await target.evaluate(el => {
      const article = el.closest('article');
      delete article.dataset.nativeContext;
      document.addEventListener(
        'contextmenu',
        event => {
          article.dataset.nativeContext = String(!event.defaultPrevented);
        },
        {once: true}
      );
    });
    await target.click({button: 'right'});
    assert.equal(await last.getAttribute('data-native-context'), 'true');
    assert.equal(
      await group.count(),
      0,
      'The native target does not open actions'
    );
  }
  if (!phone) await nativeContext(link);

  const open = async () => {
    if (phone) {
      const body = await last.locator('.reply-copy').boundingBox();
      const line = await link.evaluate(el => el.getClientRects()[1].toJSON());
      const point = {
        x: Math.round(body.x + body.width - 12),
        y: Math.round(line.y + line.height / 2)
      };
      assert.ok(
        await last.evaluate((row, {x, y}) => {
          const hit = document.elementFromPoint(x, y);
          return row.contains(hit) && !hit.closest('a');
        }, point)
      );
      await holdAt(point);
    } else await last.press('Enter');
    await copy.waitFor();
    const popup = await group.boundingBox();
    const compose = await composer.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(popup.x >= 0 && popup.y >= 0);
    assert.ok(popup.x + popup.width <= viewport.width);
    if (phone) assert.ok(popup.y + popup.height <= compose.y);
    assert.ok(popup.y + popup.height <= viewport.height);
  };
  await open();
  await screenshot('actions');
  if (phone) await copy.tap();
  else await page.keyboard.press('Enter');
  await eventually(
    async () => (await last.getByRole('status').textContent()) === 'Copied',
    'Copy confirms success'
  );
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    expected
  );
  assert.equal(await copy.count(), 0);
  await open();
  if (phone) await reply.tap();
  else {
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
  }
  assert.equal(
    await page.locator('#reply-excerpt').textContent(),
    phone ? `[${north}](${northURL})` : expected
  );
  assert.ok(await draft(page).evaluate(el => el === document.activeElement));
  assert.equal(await button(page, 'Send').isEnabled(), false);
  await button(page, 'Remove reply quote').click();
  if (phone) {
    await last.press('Enter');
    await reply.tap();
    assert.equal(await page.locator('#reply-excerpt').textContent(), expected);
    await button(page, 'Remove reply quote').click();
  }
  if (!phone) {
    const first = prose.locator('p').first();
    await first.click({clickCount: 3});
    await first.click({button: 'right', position: {x: 20, y: 13}});
    await button(earlier, 'Reply').click();
    assert.equal(
      await page.locator('#reply-excerpt').textContent(),
      'Earlier observations.',
      'Native paragraph selection must not quote the following paragraph'
    );
    await button(page, 'Remove reply quote').click();
  }
  const paragraph = prose.locator('p').last();
  await paragraph.evaluate(el => el.scrollIntoView({block: 'center'}));
  await paragraph.evaluate(el => getSelection().selectAllChildren(el));
  await earlier.press('Enter');
  await button(earlier, 'Reply').click();
  assert.equal(await page.locator('#reply-excerpt').textContent(), targeted);
  const followup = 'Which note was most useful?';
  await draft(page).fill(followup);
  await button(page, 'Send').click();
  await eventually(
    () => submissions.length === 3,
    'Explicit follow-up reached stock'
  );
  assert.equal(
    submissions.at(-1),
    `Replying to an earlier assistant message:\n${targeted.replace(/^/gm, '> ')}\n\n${followup}`
  );
  await status(page, 'Ready');
  await draft(page).fill('Show code samples');
  await button(page, 'Send').click();
  await last.getByText('Two options:', {exact: true}).waitFor();
  await status(page, 'Ready');
  if (!phone) await nativeContext(last.locator('pre').first());
  for (const expected of ['echo morning', 'echo evening']) {
    const code = last.locator('pre code').filter({hasText: expected});
    await code.evaluate(el => getSelection().selectAllChildren(el));
    await last.press('Enter');
    await reply.click();
    assert.equal(await page.locator('#reply-excerpt').textContent(), expected);
    await button(page, 'Remove reply quote').click();
  }
  await last
    .locator('pre code')
    .first()
    .evaluate(el => {
      const text = el.firstChild;
      const from = text.data.indexOf('private');
      getSelection().setBaseAndExtent(text, from, text, from + 7);
    });
  await last.press('Enter');
  await reply.click();
  await last
    .getByText('This passage can’t be quoted.', {exact: true})
    .waitFor();
  assert.equal(await button(page, 'Remove reply quote').isVisible(), false);
  return {
    exactMarkdownCopied: true,
    activatedURL: northURL,
    focusReturnedToDraft: true,
    warmShift,
    touchHolds
  };
});
