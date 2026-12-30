import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {
  attachmentPicker,
  button,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

async function checkTopicHoldVoice(page, normal, moved) {
  const phone = process.argv[2] === 'phone';
  const touch = phone ? await page.context().newCDPSession(page) : null;
  // Pause at the microphone permission boundary so the dialog can be checked
  // before denial closes it. Never access the host microphone.
  const mic = await page.evaluateHandle(() => {
    const pending = {calls: 0};
    navigator.mediaDevices.getUserMedia = () =>
      new Promise((_, reject) => {
        pending.calls++;
        pending.deny = () => reject(new DOMException('', 'NotAllowedError'));
      });
    return pending;
  });
  const calls = () => mic.evaluate(pending => pending.calls);
  async function hold(
    row,
    {moveBefore, pendingVoice, moveAfter, extended} = {}
  ) {
    await row.scrollIntoViewIfNeeded();
    const {x, y, width, height} = await row.boundingBox();
    const start = {x: Math.round(x + width / 2), y: Math.round(y + height / 2)};
    const end = {...start, y: start.y - height};
    const input = (type, point) =>
      touch.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: point ? [point] : []
      });
    const move = ({x, y}) =>
      touch ? input('touchMove', {x, y}) : page.mouse.move(x, y);
    if (touch) {
      await input('touchStart', start);
    } else {
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
    }
    if (moveBefore) await move(end);
    if (pendingVoice) {
      await pendingVoice.getByText('Release to start', {exact: true}).waitFor({
        timeout: 1500
      });
      await pendingVoice.getByText('Wings Voice', {exact: true}).waitFor();
      for (const name of ['Mute', 'Captions']) {
        const control = pendingVoice.getByRole('button', {name, exact: true});
        assert.equal(await control.isVisible(), true);
        assert.equal(await control.isDisabled(), true);
      }
    } else {
      await delay(450);
      assert.equal(await page.locator('#voice-screen').isVisible(), false);
    }
    assert.equal(await calls(), 0, 'Holding without release must not start the mic');
    if (extended) {
      await move({...start, x: start.x - (phone ? 14 : 3)});
      assert.equal(
        await pendingVoice
          .getByText('Release to start', {exact: true})
          .isVisible(),
        true,
        'A long hold with slight drift keeps the preview armed'
      );
      // Don't evaluate the page after waiting: Playwright can renew activation.
      await delay(phone ? 2600 : 5250);
    }
    if (moveAfter) {
      await move(end);
      await pendingVoice.waitFor({state: 'hidden'});
    }
    if (touch) await input('touchEnd');
    else await page.mouse.up();
  }

  const showTopics = button(page, 'Show Topics');
  if (!phone && (await showTopics.isVisible())) await showTopics.click();
  if (phone) await normal.tap();
  else await normal.click();
  await status(page, 'Ready');
  assert.equal(await calls(), 0, 'Normal topic activation must not start the mic');
  if (phone) await button(page, 'Back to Topics').tap();

  await hold(moved, {moveBefore: true});
  assert.equal(await calls(), 0, 'A moved press must not start the mic');
  const name = 'Research notes 01';
  const row = button(page, name);
  const voice = page.getByRole('dialog', {name, exact: true});
  const before = await page.evaluate(() => location.href);
  await hold(row, {pendingVoice: voice, moveAfter: true});
  assert.equal(await page.evaluate(() => location.href), before);
  assert.equal(await calls(), 0, 'Dragging after preview must not start the mic');

  const closes = await page.locator('#voice-screen').evaluateHandle(dialog => {
    const state = {count: 0};
    const observer = new MutationObserver(records => {
      state.count += records.filter(record => record.oldValue !== null).length;
    });
    observer.observe(dialog, {
      attributes: true,
      attributeFilter: ['open'],
      attributeOldValue: true
    });
    state.stop = () => observer.disconnect();
    return state;
  });
  await hold(row, {pendingVoice: voice, extended: true});
  await eventually(async () => (await calls()) === 1, 'Mic starts after release');
  assert.equal(await voice.isVisible(), true);
  for (const name of ['Mute', 'Captions'])
    assert.equal(await voice.getByRole('button', {name, exact: true}).isEnabled(), true);
  assert.equal(await closes.evaluate(state => state.count), 0);
  await closes.evaluate(state => state.stop());
  await mic.evaluate(pending => pending.deny());
  await page.getByText('Microphone permission was denied.', {exact: true}).waitFor();
  await voice.waitFor({state: 'hidden'});
  await page.getByRole('heading', {name, level: 1}).waitFor();
  assert.equal(await page.getByRole('article', {name: 'User', exact: true}).count(), 0);
}

await run('keyboard', async ({page}) => {
  await createTopic(page, 'Project notes');
  await createTopic(page, 'Release planning');
  await page.goto(`${origin}/#/topics`);

  const gear = button(page, 'App settings');
  const first = button(page, 'Release planning');
  const middle = button(page, 'Project notes');
  const last = page.getByRole('button', {name: /^Fixture Matrix topic\b/});
  const unread = last.getByText('1 unread', {exact: true});
  await last.waitFor();
  assert.equal(await unread.isVisible(), true);
  const press = key => page.keyboard.press(key);
  const focused = target =>
    target.evaluate(el => document.activeElement === el);
  const outlined = target =>
    target.evaluate(el => {
      const {outlineStyle, outlineWidth} = getComputedStyle(el);
      return outlineStyle === 'solid' && parseFloat(outlineWidth) >= 2;
    });
  if (process.argv[2] === 'phone') {
    await gear.tap();
    await page.getByRole('dialog', {name: 'App settings'}).waitFor();
    assert.equal(
      await page.getByRole('heading', {name: 'Keyboard help'}).isVisible(),
      false
    );
    await button(page, 'Back').tap();
    await middle.focus();
    for (const key of [
      'ArrowUp',
      'ArrowDown',
      'Home',
      'End',
      'PageUp',
      'PageDown'
    ]) {
      await press(key);
      assert.equal(
        await focused(middle),
        true,
        `Compact ${key} must not move Topic focus`
      );
    }
    await middle.tap();
    await status(page, 'Ready');
    const message = draft(page);
    await message.fill('Draft on phone');
    const chat = page.url();
    await press('Escape');
    assert.equal(await focused(message), true);
    assert.equal(page.url(), chat);
    assert.equal(await message.getAttribute('aria-keyshortcuts'), null);
    for (const target of [
      page.getByRole('region', {name: 'Message history'}),
      button(page, 'Topic actions')
    ]) {
      await target.focus();
      await press('Escape');
      assert.equal(
        await focused(target),
        true,
        'Compact Escape leaves chat focus unchanged'
      );
      assert.equal(page.url(), chat);
    }
    await button(page, 'Back to Topics').tap();
    await first.tap();
    await status(page, 'Ready');
    assert.equal(
      await page
        .getByRole('heading', {name: 'Release planning', level: 1})
        .isVisible(),
      true
    );
    await button(page, 'Back to Topics').tap();
    await middle.tap();
    await status(page, 'Ready');
    assert.equal(await message.inputValue(), 'Draft on phone');

    const back = button(page, 'Back to Topics');
    const list = page.getByRole('navigation', {name: 'Topics'});
    const heading = list.getByRole('heading', {name: 'Inbox'});
    const row = button(page, 'Research notes 12');
    const scrollTop = () => list.evaluate(el => el.scrollTop);
    const returnedByPointer = async topic => {
      await page.waitForURL(`${origin}/#/topics`);
      assert.equal(await focused(heading), true);
      assert.equal(await outlined(topic), false);
      assert.equal(await topic.getAttribute('aria-current'), null);
      assert.equal(await unread.isVisible(), true);
    };
    // Tapping Back can leave its existing keyboard focus indicator active.
    await back.focus();
    await press('Shift+Tab');
    await press('Tab');
    assert.equal(await focused(back), true);
    assert.equal(await outlined(back), true);
    await back.tap();
    await returnedByPointer(middle);
    await press('Tab');
    assert.equal(await focused(button(page, 'Inbox previews')), true);
    await press('Tab');
    assert.equal(await focused(first), true);
    assert.equal(await outlined(first), true);

    await list.evaluate(el => (el.scrollTop = 360));
    const scroll = await scrollTop();
    await row.tap();
    await status(page, 'Ready');
    await message.tap();
    await press('a');
    await page.goBack();
    await returnedByPointer(row);
    assert.equal(await scrollTop(), scroll);

    await row.focus();
    await press('Enter');
    await status(page, 'Ready');
    await back.focus();
    await press('Enter');
    await page.waitForURL(`${origin}/#/topics`);
    assert.equal(await focused(row), true);
    assert.equal(await outlined(row), true);
    assert.equal(await scrollTop(), scroll);

    await press('Enter');
    await status(page, 'Ready');
    await page.goBack();
    await page.waitForURL(`${origin}/#/topics`);
    assert.equal(await focused(row), true);
    assert.equal(await outlined(row), true);
    assert.equal(await unread.isVisible(), true);

    // A zero-detail activation represents the non-pointer Back click from AT.
    await row.tap();
    await status(page, 'Ready');
    await back.evaluate(el => el.click());
    await page.waitForURL(`${origin}/#/topics`);
    assert.equal(await focused(row), true);
    await checkTopicHoldVoice(page, middle, first);

    return [
      'Compact shortcuts and help are off; tap navigation and drafts are unchanged',
      'Touch return focuses Topics without outlining a row or changing scroll or unread state',
      'Keyboard and non-pointer Back restore the originating row',
      'Extended topic holds survive slight drift; taps and canceled holds leave the mic off'
    ];
  }
  const message = draft(page);
  const feed = page.getByRole('region', {name: 'Message history'});
  await middle.click();
  await status(page, 'Ready');
  await message.click();
  await press('Escape');
  assert.equal(
    await focused(middle),
    true,
    'The first Escape from the composer focuses the current topic'
  );
  assert.equal(
    await outlined(middle),
    true,
    'The first Escape paints a keyboard outline'
  );
  await press('Escape');
  assert.equal(await focused(message), true);
  // Exercise an Escape that does not change the browser's pointer modality.
  await feed.click();
  await feed.dispatchEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true
  });
  assert.equal(await focused(middle), true);
  assert.equal(
    await outlined(middle),
    true,
    'Escape paints an outline even without native keyboard modality'
  );
  await page.goto(`${origin}/#/topics`);

  await gear.focus();
  for (const [key, target] of [
    ['Tab', button(page, 'Inbox previews')],
    ['Tab', first],
    ['Tab', middle],
    ['Shift+Tab', first],
    ['ArrowUp', first],
    ['ArrowDown', middle],
    ['ArrowUp', first],
    ['End', last],
    ['ArrowDown', last],
    ['Home', first],
    ['Control+End', first],
    ['Shift+ArrowDown', first],
    ['ArrowDown', middle]
  ]) {
    await press(key);
    assert.equal(await focused(target), true, `Unexpected focus after ${key}`);
    assert.equal(page.url(), `${origin}/#/topics`, `${key} opened a topic`);
    assert.equal(await unread.isVisible(), true, `${key} cleared unread state`);
  }
  assert.equal(await middle.evaluate(el => el.matches(':focus-visible')), true);

  const topicsPage = `${origin}/#/topics`;
  const list = page.getByRole('navigation', {name: 'Topics'});
  await first.focus();
  assert.equal(
    await page.locator('body').evaluate(el =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'PageDown',
          bubbles: true,
          cancelable: true
        })
      )
    ),
    true,
    'Wings leaves browser paging alone outside a Topic row'
  );
  const pageHeight = await list.evaluate(el => el.clientHeight);
  for (const key of ['Control+PageDown', 'Shift+PageDown']) {
    await press(key);
    assert.equal(await focused(first), true, `${key} leaves Topic focus alone`);
  }
  await press('PageDown');
  const distance = await first.evaluate(
    el =>
      document.activeElement.getBoundingClientRect().top -
      el.getBoundingClientRect().top
  );
  assert.ok(
    distance >= pageHeight - 65 && distance <= pageHeight,
    `PageDown moved focus ${distance}px of ${pageHeight}px`
  );
  assert.equal(page.url(), topicsPage);
  await press('PageUp');
  assert.equal(
    await focused(first),
    true,
    'PageUp returns focus to the start of the page'
  );
  await press('End');
  await press('PageDown');
  assert.equal(await focused(last), true, 'PageDown clamps to the last Topic');
  await press('PageUp');
  assert.equal(await focused(last), false);
  await press('PageDown');
  assert.equal(await focused(last), true, 'PageDown focuses the unread Topic');
  assert.equal(
    await unread.isVisible(),
    true,
    'Focusing the Topic must not clear unread'
  );
  assert.equal(page.url(), topicsPage, 'Paging must not open the unread Topic');

  await gear.click();
  const settings = page.getByRole('dialog', {name: 'App settings'});
  await settings.getByRole('heading', {name: 'Keyboard help'}).waitFor();
  assert.equal(
    await settings
      .getByText(/In desktop Chat, press Esc on its own/)
      .isVisible(),
    true
  );
  assert.equal(
    await settings
      .getByText(/Page Up and Page Down move focus about one visible page/)
      .isVisible(),
    true
  );
  await press('Escape');
  assert.equal(
    await settings.isVisible(),
    false,
    'Escape dismisses App settings'
  );
  await press('Tab');
  assert.equal(await focused(button(page, 'Inbox previews')), true);
  await press('Tab');
  await press('ArrowDown');
  await press('Enter');
  await status(page, 'Ready');
  assert.equal(
    await page
      .getByRole('heading', {name: 'Project notes', level: 1})
      .isVisible(),
    true
  );

  await gear.click();
  await settings.waitFor();
  await press('Escape');
  assert.equal(
    await settings.isVisible(),
    false,
    'Escape dismisses App settings from Chat'
  );
  assert.equal(await focused(gear), true);

  await button(page, 'Topic actions').click();
  const menuItem = button(page, 'Topic settings');
  await eventually(
    () => focused(menuItem),
    'Topic actions focuses its first item'
  );
  await press('ArrowDown');
  assert.equal(
    await focused(menuItem),
    true,
    'Topic navigation stays out of the menu'
  );
  await press('Escape');
  assert.equal(
    await menuItem.isVisible(),
    false,
    'Escape dismisses Topic actions'
  );
  assert.equal(
    await focused(button(page, 'Topic actions')),
    true,
    'Escape restores the menu trigger'
  );

  const search = button(page, 'Search');
  await search.click();
  const keyword = page.getByRole('searchbox');
  await keyword.fill('draft');
  await press('Escape');
  assert.equal(
    await keyword.isVisible(),
    false,
    'Search handles Escape before Chat'
  );
  assert.equal(await focused(search), true);

  const source = page.url();
  await message.fill('Original draft');
  const chooser = await attachmentPicker(page);
  await chooser.setFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Unsent')
  });
  const attachment = button(page, 'Remove notes.txt');
  await attachment.waitFor();
  await message.focus();
  assert.equal(
    await page.getByText('Esc: switch topic', {exact: true}).isVisible(),
    false
  );
  for (const [label, target] of [
    ['transcript', feed],
    ['header', search],
    ['page body', page.locator('body')]
  ]) {
    if (label === 'page body') await message.evaluate(el => el.blur());
    else await target.focus();
    assert.equal(
      await focused(target),
      true,
      `Expected initial focus on ${label}`
    );
    await press('Escape');
    assert.equal(
      await focused(middle),
      true,
      `Escape from ${label} focuses the open topic`
    );
    assert.equal(page.url(), source);
    await press('Escape');
    assert.equal(
      await focused(message),
      true,
      `Cancel from ${label} returns to the composer`
    );
    assert.equal(await message.inputValue(), 'Original draft');
  }
  await press('Shift+Escape');
  await message.dispatchEvent('keydown', {
    key: 'Escape',
    isComposing: true,
    bubbles: true
  });
  await message.dispatchEvent('keydown', {
    key: 'Escape',
    repeat: true,
    bubbles: true
  });
  assert.equal(
    await focused(message),
    true,
    'Modified, repeating and IME Escape stay in the composer'
  );

  await press('Escape');
  assert.equal(await focused(middle), true, 'Escape focuses the open topic');
  await middle.dispatchEvent('keydown', {
    key: 'Escape',
    repeat: true,
    bubbles: true
  });
  assert.equal(
    await focused(middle),
    true,
    'Repeating Escape does not cancel topic switching'
  );
  await press('ArrowUp');
  assert.equal(await focused(first), true);
  assert.equal(
    page.url(),
    source,
    'Choosing a row does not switch until Enter'
  );
  await press('Escape');
  assert.equal(
    await focused(message),
    true,
    'Escape on a row restores the original composer'
  );
  assert.equal(await message.inputValue(), 'Original draft');
  assert.equal(await attachment.isVisible(), true);

  await press('Escape');
  await press('ArrowUp');
  await press('Enter');
  await eventually(
    () => focused(message),
    'Enter focuses the destination composer'
  );
  assert.equal(
    await page
      .getByRole('heading', {name: 'Release planning', level: 1})
      .isVisible(),
    true
  );
  assert.equal(
    await message.inputValue(),
    '',
    'Drafts do not move between topics'
  );
  assert.equal(await attachment.isVisible(), false);
  await message.fill('Destination draft');
  await press('Escape');
  await press('ArrowDown');
  await press('Enter');
  await eventually(
    () => focused(message),
    'Returning focuses the original composer'
  );
  assert.equal(await message.inputValue(), 'Original draft');
  await attachment.waitFor();
  assert.equal(
    await page.getByRole('article', {name: 'User', exact: true}).count(),
    0
  );
  await attachment.click();

  const hideTopics = button(page, 'Hide Topics');
  const showTopics = button(page, 'Show Topics');
  await hideTopics.click();
  await message.click();
  await press('Escape');
  assert.equal(
    await focused(middle),
    true,
    'Escape from the composer reveals the hidden sidebar'
  );
  assert.equal(
    await outlined(middle),
    true,
    'The first Escape outlines the topic in the revealed sidebar'
  );
  assert.equal(await middle.getAttribute('aria-current'), 'true');
  assert.equal(
    await page.evaluate(() =>
      localStorage.getItem('channels.topics-collapsed')
    ),
    'true'
  );
  await press('Escape');
  assert.equal(await focused(message), true);
  assert.equal(
    await showTopics.isVisible(),
    true,
    'Cancel restores the hidden sidebar'
  );
  await press('Escape');
  await press('ArrowUp');
  await press('Enter');
  await eventually(
    () => focused(message),
    'Switching from a hidden sidebar focuses the destination composer'
  );
  assert.equal(
    await showTopics.isVisible(),
    true,
    'Switching restores the hidden sidebar'
  );
  assert.equal(await message.inputValue(), 'Destination draft');

  await message.fill('One line');
  await press('Home');
  assert.equal(await message.evaluate(el => el.selectionStart), 0);
  await press('End');
  await press('Shift+Enter');
  await page.keyboard.type('Another line');
  assert.equal(await message.inputValue(), 'One line\nAnother line');
  await press('Enter');
  await page
    .getByRole('article', {name: 'User', exact: true})
    .getByText('One line Another line')
    .waitFor();
  await page
    .getByRole('article', {name: 'Assistant', exact: true})
    .getByText('Fixture reply')
    .waitFor();
  await checkTopicHoldVoice(page, middle, first);
  return [
    'Tab order, page-sized focus movement, route and unread state',
    'Workspace help and native topic activation',
    'Escape from the composer, transcript, header and body; collapsed rail, cancel and preserved drafts',
    'Menu, dialog and search precedence; composer keys',
    'Extended topic holds start voice only on release; clicks and canceled holds leave the mic off'
  ];
});
