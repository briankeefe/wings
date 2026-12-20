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
  const earlierActions = button(earlier, 'Message actions');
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
  await page.getByText('Earlier observations.', {exact: true}).waitFor();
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
  assert.equal(
    await earlierActions.evaluate(el => {
      const box = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.x + 22, box.y + 22));
    }),
    false,
    'The unrevealed ellipsis cannot receive pointer input'
  );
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
  const targeted = `${notes.slice(0, 500).trimEnd()}…`;
  if (phone) {
    // Keep the long reply's end offscreen, then press at both edges of the feed.
    const viewport = page.viewportSize();
    await page.setViewportSize({width: 360, height: 540});
    await earlier
      .getByText('Earlier observations.', {exact: true})
      .evaluate(el => el.scrollIntoView({block: 'start'}));
    const touch = await context.newCDPSession(page);
    const scroll = () => feed.evaluate(el => el.scrollTop);
    const hold = async edge => {
      const frame = await feed.boundingBox();
      const press = {
        x: Math.round(frame.x + frame.width - 20),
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
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [press]
      });
      await delay(650);
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: []
      });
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
      assert.equal(
        await earlierActions.evaluate(el => getComputedStyle(el).opacity),
        '0'
      );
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
    await button(earlier, 'Copy').tap();
    await earlier
      .getByRole('status')
      .filter({hasText: /^Copied$/})
      .waitFor();
    const plain = `Earlier observations.\n\n${notes}`.trimEnd();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      plain
    );
    assert.ok(Math.abs((await scroll()) - beforeCopy) <= 1);
    const beforeReply = await hold('bottom');
    await button(earlier, 'Reply').tap();
    assert.equal(await page.locator('#reply-excerpt').textContent(), targeted);
    assert.ok(await draft(page).evaluate(el => el === document.activeElement));
    assert.ok(Math.abs((await scroll()) - beforeReply) <= 1);
    await button(page, 'Remove reply quote').tap();
    await page.setViewportSize(viewport);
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
  const actions = button(last, 'Message actions');
  const copy = button(last, 'Copy');
  const reply = button(last, 'Reply');
  assert.equal(await copy.count(), 0);
  const opacity = () => actions.evaluate(el => getComputedStyle(el).opacity);
  if (phone) {
    assert.ok(await link.evaluate(el => el.getClientRects().length > 1));
    assert.equal(await opacity(), '1');
  } else {
    assert.equal(await opacity(), '0');
    const before = await last.boundingBox();
    const scroll = await feed.evaluate(el => el.scrollTop);
    await last.hover();
    assert.equal(await opacity(), '1');
    assert.deepEqual(await last.boundingBox(), before);
    assert.equal(await feed.evaluate(el => el.scrollTop), scroll);
    await page.mouse.move(1, 1);
    await last.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press('Tab');
    assert.ok(await actions.evaluate(el => el === document.activeElement));
    assert.deepEqual(await last.boundingBox(), before);
    assert.equal(await feed.evaluate(el => el.scrollTop), scroll);
    const trigger = await actions.boundingBox();
    assert.ok(trigger.x + trigger.width <= before.x);
  }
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

  const open = async () => {
    if (phone) await actions.tap();
    else {
      await actions.focus();
      await page.keyboard.press('Enter');
    }
    await copy.waitFor();
    const group = last.getByRole('group', {name: 'Message actions'});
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
  assert.equal(await page.locator('#reply-excerpt').textContent(), expected);
  assert.ok(await draft(page).evaluate(el => el === document.activeElement));
  assert.equal(await button(page, 'Send').isEnabled(), false);
  await button(page, 'Remove reply quote').click();
  if (!phone) {
    const first = prose.locator('p').first();
    await first.click({clickCount: 3});
    await earlierActions.press('Enter');
    await button(earlier, 'Reply').click();
    assert.equal(
      await page.locator('#reply-excerpt').textContent(),
      'Earlier observations.',
      'Native paragraph selection must not quote the following paragraph'
    );
    await button(page, 'Remove reply quote').click();
  }
  const paragraph = prose.locator('p').last();
  await earlierActions.evaluate(el => el.scrollIntoView({block: 'center'}));
  await paragraph.evaluate(el => getSelection().selectAllChildren(el));
  await earlierActions.press('Enter');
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
  for (const expected of ['echo morning', 'echo evening']) {
    const code = last.locator('pre code').filter({hasText: expected});
    await code.evaluate(el => getSelection().selectAllChildren(el));
    await actions.press('Enter');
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
  await actions.press('Enter');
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
