import assert from 'node:assert/strict';
import {button, draft, origin, run, status} from './browser.mjs';

await run('topic-filter', async ({context, page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  if (phone) await page.setViewportSize({width: 320, height: 700});
  const topicsPage = `${origin}/#/topics`;
  const list = page.getByRole('navigation', {name: 'Topics', exact: true});
  const open = button(page, 'Search topics');
  const close = button(page, 'Close topic search');
  const clear = button(page, 'Clear topic search');
  const pinnedHeading = list.getByRole('heading', {
    name: 'Pinned',
    exact: true
  });
  const field = page.getByRole('searchbox', {
    name: 'Search topics by name or recent message'
  });
  const pinned = list.getByRole('button', {
    name: /^Research notes 13\b.*Pinned/
  });
  const unread = list.getByRole('button', {
    name: /^Fixture Matrix topic\b.*1 unread/
  });
  const other = button(page, 'Research notes 03');
  const target = button(page, 'Research notes 23');
  const press = key => page.keyboard.press(key);
  const activate = el => (phone ? el.tap() : el.click());
  const fill = el =>
    el.evaluate(node => getComputedStyle(node).backgroundColor);
  const focused = el => el.evaluate(node => node === document.activeElement);
  const scroll = () => list.evaluate(el => el.scrollTop);
  const names = () =>
    list.locator('.topic-row:not([hidden]) .topic-name').allTextContents();
  const requests = [];
  let tracking = false;
  let gate;
  await page.routeWebSocket('**/api/ws?*', socket => {
    const stock = socket.connectToServer();
    socket.onMessage(async raw => {
      const {method} = JSON.parse(raw);
      if (tracking && /^(topic|session|prompt)\./.test(method))
        requests.push(method);
      if (gate && method === 'topic.history') {
        gate.started.resolve();
        await gate.release.promise;
      }
      stock.send(raw);
    });
  });
  page.on('request', request => {
    if (tracking && request.resourceType() === 'fetch')
      requests.push(request.url());
  });

  await page.goto(topicsPage);
  await unread.waitFor();
  await pinned.waitFor();
  assert.equal(await field.isVisible(), false);
  const unfiltered = await names();
  assert.equal(unfiltered[0], 'Research notes 13');
  assert.equal(await pinnedHeading.isVisible(), true);
  const closedFill = await fill(open);
  if (phone) {
    const input = await context.newCDPSession(page);
    const {x, y, width, height} = await open.boundingBox();
    await input.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{x: x + width / 2, y: y + height / 2}]
    });
    assert.notEqual(await fill(open), closedFill, 'Finger-down paints press');
    await input.send('Input.dispatchTouchEvent', {
      type: 'touchCancel',
      touchPoints: []
    });
    assert.equal(await fill(open), closedFill, 'Cancelled press clears paint');
    assert.equal(await field.isVisible(), false);
    await input.detach();
  }
  await activate(open);
  assert.notEqual(await fill(close), closedFill, 'Open filter stays marked');
  await field.fill('13');
  assert.deepEqual(await names(), ['Research notes 13']);
  assert.equal(await pinned.isVisible(), true);
  assert.equal(await pinnedHeading.isVisible(), false);
  await activate(clear);
  assert.equal(await pinnedHeading.isVisible(), true);
  await activate(close);
  if (phone) {
    assert.equal(
      await fill(open),
      closedFill,
      'Closing tap leaves no hover fill'
    );
  }
  assert.deepEqual(await names(), unfiltered);
  await screenshot('closed');
  await list.evaluate(el => (el.scrollTop = 360));
  const before = await scroll();
  assert.ok(before > 0);
  tracking = true;
  await activate(open);
  assert.equal(await focused(field), true);
  assert.equal(await close.getAttribute('aria-expanded'), 'true');
  await field.fill('EaRcH NoTeS');
  assert.deepEqual(
    await names(),
    unfiltered.filter(name => name.startsWith('Research notes'))
  );
  await field.fill('3');
  const hits = unfiltered.filter(name => name.includes('3'));
  assert.deepEqual(await names(), hits);
  assert.equal(await pinned.isVisible(), true);
  assert.equal(await unread.isVisible(), false);
  assert.equal(
    await page.locator('.identity').evaluate(header => {
      const gear = header.querySelector('#app-gear');
      const panel = document.querySelector('#topics');
      return (
        gear.getBoundingClientRect().right <=
          header.getBoundingClientRect().right &&
        panel.scrollWidth <= panel.clientWidth &&
        document.documentElement.scrollWidth === innerWidth
      );
    }),
    true,
    'Header actions and filter must fit inside the Topics pane'
  );
  await screenshot('filtered');
  await field.fill('pinned');
  assert.equal(await list.getByText('No matching topics.').isVisible(), true);
  assert.deepEqual(await names(), []);
  await activate(clear);
  assert.equal(await field.inputValue(), '');
  assert.equal(await focused(field), true);
  assert.deepEqual(await names(), unfiltered);
  assert.equal(await scroll(), before);
  assert.equal(await unread.isVisible(), true);

  await field.fill('3');
  await press('Escape');
  assert.equal(await field.isVisible(), false);
  assert.equal(await focused(open), true);
  assert.deepEqual(await names(), unfiltered);
  assert.equal(await scroll(), before);
  assert.equal(page.url(), topicsPage);
  tracking = false;
  assert.deepEqual(requests, [], 'Filtering must not make data requests');

  const back = button(page, 'Back to Topics');
  const goBack = async () => {
    if (phone) await back.tap();
    else await page.goBack();
    await page.waitForURL(topicsPage);
    await target.waitFor();
    assert.equal(await field.inputValue(), '3');
  };
  await activate(open);
  await field.fill('3');
  await press('Tab');
  assert.equal(await focused(clear), true);
  await press('Tab');
  assert.equal(await focused(pinned), true);
  if (phone) {
    await press('Tab');
    assert.equal(await focused(other), true);
    await press('Tab');
  } else {
    await press('End');
    assert.equal(await focused(button(page, 'Research notes 33')), true);
    await press('Home');
    assert.equal(await focused(pinned), true);
    await press('ArrowDown');
    assert.equal(await focused(other), true);
    await press('ArrowDown');
  }
  assert.equal(await focused(target), true);
  await press('Enter');
  await status(page, 'Ready');
  const targetChat = page.url();
  await draft(page).fill('Draft in Research notes 23');
  await goBack();
  if (phone) assert.equal(await focused(list), true);
  await activate(other);
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), '');
  await draft(page).fill('Separate draft in Research notes 03');
  await goBack();
  await activate(target);
  await status(page, 'Ready');
  assert.equal(page.url(), targetChat);
  assert.equal(await draft(page).inputValue(), 'Draft in Research notes 23');

  if (!phone) {
    const headerPaint = el =>
      el.evaluate(node => {
        const {backgroundColor, borderRadius, boxShadow, color} =
          getComputedStyle(node);
        return {backgroundColor, borderRadius, boxShadow, color};
      });
    const actions = button(page, 'Topic actions');
    const search = button(page, 'Search');
    await search.hover();
    const searchHover = await headerPaint(search);
    await actions.hover();
    assert.deepEqual(await headerPaint(actions), searchHover);
    await actions.click();
    await button(page, 'Topic settings').waitFor();
    assert.deepEqual(await headerPaint(actions), searchHover);
    await press('Escape');
  }

  await activate(button(page, 'Search'));
  await page
    .getByRole('searchbox', {name: 'Search messages in this topic'})
    .waitFor();
  await activate(button(page, 'Back to chat'));
  if (phone) {
    await back.focus();
    await press('Enter');
    await target.waitFor();
    assert.equal(await focused(target), true);
    await activate(close);
  } else {
    await activate(button(page, 'Hide Topics'));
    assert.equal(await list.isVisible(), false);
    assert.equal(await focused(button(page, 'Show Topics')), true);
    await activate(button(page, 'Show Topics'));
    assert.equal(await field.isVisible(), false);
    assert.equal(await draft(page).inputValue(), 'Draft in Research notes 23');
  }
  assert.equal(await scroll(), before);

  if (phone) {
    await activate(target);
    await status(page, 'Ready');
  }
  const phrase = 'Garden reply 115';
  await draft(page).fill(phrase);
  await activate(button(page, 'Send'));
  await page.getByRole('article', {name: 'Assistant'}).waitFor();
  await status(page, 'Ready');
  const message = page.getByRole('article', {name: 'User', exact: true});
  const row = await message.getAttribute('data-id');
  await draft(page).fill('Private unsent text');
  const leave = async () => {
    if (phone) await activate(back);
    else await page.goBack();
    await page.waitForURL(topicsPage);
    await list.waitFor();
    if (!(await field.isVisible())) await activate(open);
  };
  await leave();
  const recent = list.getByRole('region', {name: 'Recent messages'});
  const result = recent.getByRole('button', {
    name: /Research notes 23.*You.*Garden reply 115/
  });
  tracking = true;
  await field.fill('Private unsent');
  assert.equal(await recent.isVisible(), false);
  await field.fill('Fixture reply');
  await recent.getByRole('button', {name: /Hermes.*Fixture reply/}).waitFor();
  await field.fill(phrase.toUpperCase());
  await result.waitFor();
  tracking = false;
  assert.deepEqual(requests, [], 'Message filtering must be entirely local');
  assert.deepEqual(await names(), []);
  assert.equal(await result.locator('mark').textContent(), phrase);
  assert.equal(await recent.getByRole('button').count(), 1);
  await screenshot('recent');

  const selectHeld = async () => {
    gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
    await activate(result);
    await gate.started.promise;
    await message.waitFor();
    assert.equal(await focused(message), false, 'Never jump to a warm preview');
  };
  const release = () => {
    gate.release.resolve();
    gate = undefined;
  };
  await selectHeld();
  release();
  await status(page, 'Ready');
  assert.equal(page.url(), targetChat);
  assert.equal(await message.getAttribute('data-id'), row);
  assert.equal(await focused(message), true);
  assert.equal(await draft(page).inputValue(), 'Private unsent text');
  await leave();
  assert.equal(await field.inputValue(), phrase.toUpperCase());
  await result.waitFor();

  await context.setOffline(true);
  await recent.waitFor({state: 'hidden'});
  assert.equal(await list.getByText(phrase).count(), 0);
  await context.setOffline(false);
  await result.waitFor();

  // The exact old row still exists after Start fresh, but is now archived.
  const second = await context.newPage();
  await second.goto(targetChat);
  await status(second, 'Ready');
  await button(second, 'Topic actions').click();
  await button(second, 'Topic settings').click();
  await button(second, 'Start fresh').click();
  await selectHeld();
  await button(second, 'Confirm start fresh').click();
  await second.getByRole('separator', {name: 'Fresh context'}).waitFor();
  release();
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await status(page, 'Ready');
  assert.match(
    await page.locator('#notice').textContent(),
    /no longer available/
  );
  assert.equal(await focused(message), false);
  await second.close();
  await leave();
  assert.equal(await recent.isVisible(), false, 'No prior context results');
  await activate(close);
  const beforeOffline = await names();

  await context.setOffline(true);
  await activate(open);
  await field.fill('fIxTuRe mAtRiX');
  assert.equal(await unread.isVisible(), true);
  assert.deepEqual(
    await names(),
    unfiltered.filter(name => /fixture matrix/i.test(name))
  );
  await press('Escape');
  assert.deepEqual(await names(), beforeOffline);
  assert.equal(await unread.isVisible(), true);
  return {
    dataRequestsWhileFiltering: requests.length,
    restoredScrollCssPx: before,
    viewportCssPx: page.viewportSize().width,
    navigation: phone ? 'Tab and compact Back' : 'Arrow keys and rail collapse'
  };
});
