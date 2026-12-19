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
  const field = page.getByRole('searchbox', {name: 'Search topics by name'});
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
  const focused = el => el.evaluate(node => node === document.activeElement);
  const scroll = () => list.evaluate(el => el.scrollTop);
  const names = () =>
    list.locator('.topic-row:not([hidden]) .topic-name').allTextContents();
  const requests = [];
  let tracking = false;
  page.on('websocket', ws => {
    ws.on('framesent', ({payload}) => {
      const {method} = JSON.parse(payload);
      if (tracking && /^(topic|session)\./.test(method)) requests.push(method);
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
  if (phone) {
    const heading = list.getByRole('heading', {name: 'Topics'});
    assert.equal(await focused(heading), true);
  }
  await activate(other);
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), '');
  await draft(page).fill('Separate draft in Research notes 03');
  await goBack();
  await activate(target);
  await status(page, 'Ready');
  assert.equal(page.url(), targetChat);
  assert.equal(await draft(page).inputValue(), 'Draft in Research notes 23');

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

  await context.setOffline(true);
  await activate(open);
  await field.fill('fIxTuRe mAtRiX');
  assert.equal(await unread.isVisible(), true);
  assert.deepEqual(
    await names(),
    unfiltered.filter(name => /fixture matrix/i.test(name))
  );
  await press('Escape');
  assert.deepEqual(await names(), unfiltered);
  assert.equal(await unread.isVisible(), true);
  return {
    dataRequestsWhileFiltering: requests.length,
    restoredScrollCssPx: before,
    viewportCssPx: page.viewportSize().width,
    navigation: phone ? 'Tab and compact Back' : 'Arrow keys and rail collapse'
  };
});
