import assert from 'node:assert/strict';
import {
  attachmentPicker,
  button,
  draft,
  eventually,
  origin,
  run,
  status,
  trackMessageArrivals
} from './browser.mjs';

await run('native-timeline', async ({context, page, screenshot}) => {
  const desktop = process.argv[2] === 'desktop';
  const arrivals = await trackMessageArrivals(page);
  let continued = false;
  const first =
    '**Timeline first turn**' + '\nReading position fixture.'.repeat(55);
  let omitOlder = false;
  const scheduledEvent = '1'.repeat(32);
  let scheduledLanding = false;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method !== 'session.transcript') return stock.send(raw);
      // Exercise the real stock cursor without generating 100 messages.
      continued ||= Boolean(frame.params.cursor);
      stock.send(
        JSON.stringify({...frame, params: {...frame.params, limit: 1}})
      );
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (
        (!omitOlder && !scheduledLanding) ||
        !Array.isArray(frame.result?.rows)
      )
        return browser.send(raw);
      // Omitted or reclassified rows are not the prefix certified by stock.
      // Withhold the forward cursor's validation, not the paging cursor.
      delete frame.result.reset;
      if (omitOlder)
        frame.result.rows = frame.result.rows.filter(row => row.text !== first);
      const scheduled =
        scheduledLanding && frame.result.rows.find(row => row.text === first);
      if (scheduled) {
        scheduled.display_kind = 'internal_notification';
        delete scheduled.timestamp;
        scheduled.display_metadata = {
          completion_note: ['["cron","timeline"]'],
          completion_admission: scheduledEvent
        };
      }
      browser.send(JSON.stringify(frame));
    });
  });
  await page.goto(`${origin}/#/topics`);
  const topic = page.getByRole('button', {name: /^Fixture Matrix topic\b/});
  const rail = page.getByRole('navigation', {name: 'Topics'});
  const feed = page.getByRole('region', {name: 'Message history'});
  const aligned = row =>
    eventually(
      () =>
        row.evaluate(el => {
          const top = el.closest('#feed').getBoundingClientRect().top;
          return (
            Math.abs(el.getBoundingClientRect().top - top - 8) <= 1 &&
            (!el.previousElementSibling ||
              el.previousElementSibling.getBoundingClientRect().bottom <= top)
          );
        }),
      'The sent message is inset 8 px with no earlier rows visible'
    );
  await topic.waitFor();
  const initialRail = await rail.boundingBox();
  const initialTopic = await topic.boundingBox();
  assert.equal(await feed.isVisible(), false);
  if (desktop) {
    assert.ok(
      initialRail.width < page.viewportSize().width / 2,
      'Desktop index uses the same narrow rail as Chat'
    );
    assert.equal(
      await page.getByRole('main').innerText(),
      '',
      'The desktop conversation pane stays blank until a topic opens'
    );
  } else
    assert.equal(
      initialRail.width,
      page.viewportSize().width,
      'Phone Topics uses one pane'
    );
  await screenshot('topics-index');
  await topic.focus();
  await page.keyboard.press('Enter');
  await status(page, 'Ready');
  const bookmark = page.url();
  assert.equal(
    await feed.evaluate(node => node === document.activeElement),
    true
  );
  if (desktop) {
    assert.deepEqual(await rail.boundingBox(), initialRail);
    assert.deepEqual(
      await topic.boundingBox(),
      initialTopic,
      'Selection does not reflow the desktop row'
    );
  } else assert.equal(await rail.isVisible(), false);
  const back = button(page, 'Back to Topics');
  const search = button(page, 'Search');
  assert.equal(await back.isVisible(), !desktop);
  if (await back.isVisible()) {
    await back.focus();
    await page.keyboard.press('Enter');
    await eventually(
      () => topic.evaluate(node => node === document.activeElement),
      'Back focuses the originating topic'
    );
    await page.keyboard.press('Enter');
    await status(page, 'Ready');
    assert.equal(page.url(), bookmark);
    await back.focus();
    await page.keyboard.press('Tab');
    assert.equal(
      await search.evaluate(node => node === document.activeElement),
      true,
      'The title is not a tab stop'
    );
  }
  const heading = page.getByRole('heading', {
    level: 1,
    name: 'Fixture Matrix topic',
    exact: true
  });
  assert.equal(await heading.isVisible(), true);
  const user = page.getByRole('article', {name: 'User', exact: true});
  const assistant = page.getByRole('article', {name: 'Assistant', exact: true});
  const header = page.locator(desktop ? '.chat-head' : '#topic-header');
  const comet = header.locator('span#reply-comet');
  const send = button(page, 'Send');
  const actions = button(page, 'Topic actions');
  const attach = button(page, 'Attach files');
  const files = button(page, 'Files');
  const filesInHeader = await files.isVisible();
  const settings = button(page, 'Topic settings');
  await actions.focus();
  await page.keyboard.press('Enter');
  await eventually(
    () => settings.evaluate(node => node === document.activeElement),
    'Opening Topic actions focuses the first action'
  );
  assert.equal(await button(page, 'Pin topic').isVisible(), true);
  await page.keyboard.press('Escape');
  await eventually(
    () => actions.evaluate(node => node === document.activeElement),
    'Escape returns focus to Topic actions'
  );
  assert.equal(await settings.isVisible(), false);
  await page.keyboard.press('Enter');
  await settings.click();
  await page.keyboard.press('Escape');
  await eventually(
    () => actions.evaluate(node => node === document.activeElement),
    'Leaving Topic settings returns focus to Topic actions'
  );
  if (!filesInHeader) await page.keyboard.press('Enter');
  await files.click();
  await button(page, filesInHeader ? 'Close Files' : 'Back to chat').click();
  await eventually(
    () =>
      (filesInHeader ? files : actions).evaluate(
        node => node === document.activeElement
      ),
    'Leaving Files returns focus to its trigger'
  );
  assert.equal(
    await page.getByRole('article').count(),
    0,
    'Matrix topic opens with only its native history'
  );
  assert.equal(await comet.getAttribute('aria-hidden'), 'true');
  assert.equal(await comet.isVisible(), false);
  assert.equal(
    await comet.evaluate(el => el.getAnimations({subtree: true}).length),
    0,
    'Idle Chat does not animate the divider'
  );
  assert.equal(await page.locator('#typing-indicator').count(), 0);
  const target = await attach.boundingBox();
  assert.deepEqual([target?.width, target?.height], [44, 44]);
  assert.equal(await send.isEnabled(), false);
  const message = draft(page);
  assert.equal(
    (await feed.innerText()).trim(),
    '',
    'Empty history has no explanatory copy'
  );
  assert.equal(await message.getAttribute('placeholder'), null);
  assert.equal(
    await page
      .getByRole('status')
      .filter({hasText: /^Ready$/})
      .count(),
    1
  );
  const composer = page.locator('.compose-box:visible');
  const edges = () =>
    composer.evaluate(el => {
      const style = getComputedStyle(el);
      return {
        border: style.borderBottomStyle,
        outline: style.outlineStyle,
        width: style.outlineWidth
      };
    });
  assert.equal(
    (await edges()).border,
    'solid',
    'Idle composer remains bounded'
  );
  await screenshot('empty-conversation');
  await attach.focus();
  await page.keyboard.press('Tab');
  assert.equal(
    await message.evaluate(el => el.matches(':focus-visible')),
    true
  );
  assert.deepEqual(await edges(), {
    border: 'solid',
    outline: 'solid',
    width: '2px'
  });
  assert.equal(
    await message.evaluate(el => getComputedStyle(el).boxShadow),
    'none',
    'Focus does not underline the input'
  );
  for (const key of ['a', 'b', 'Backspace', 'Backspace']) {
    await message.press(key);
    assert.equal(await send.isEnabled(), Boolean(await message.inputValue()));
    assert.equal(
      await send.locator('.send-arrow').isVisible(),
      true,
      'Draft edits keep the Send arrow'
    );
    assert.equal(
      await send.locator('.send-spinner').isVisible(),
      false,
      'Draft edits do not show sending progress'
    );
  }
  await screenshot('empty-conversation-focused');
  const chooser = await attachmentPicker(page);
  await chooser.setFiles({
    name: 'draft.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Unsent attachment')
  });
  assert.equal(
    await send.isEnabled(),
    true,
    'An attachment-only draft can be sent'
  );
  assert.equal(await send.locator('.send-arrow').isVisible(), true);
  assert.equal(
    await send.locator('.send-spinner').isVisible(),
    false,
    'Staging an attachment is not sending'
  );
  await button(page, 'Remove draft.txt').click();
  assert.equal(await send.isEnabled(), false);
  await message.focus();
  await page.emulateMedia({forcedColors: 'active'});
  assert.deepEqual(await edges(), {
    border: 'solid',
    outline: 'solid',
    width: '2px'
  });
  await page.emulateMedia({forcedColors: null});
  if (!desktop) {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: {bottom: 34}
    });
    assert.equal(
      await composer.evaluate(
        el => getComputedStyle(el.closest('form')).paddingBottom
      ),
      '34px'
    );
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets: {}});
    await cdp.detach();
  }

  const controlBounds = () =>
    Promise.all(
      [
        header,
        feed,
        ...(desktop ? [page.locator('#topics-toggle')] : [back]),
        search,
        ...(filesInHeader ? [files] : []),
        actions,
        message,
        attach,
        page.locator('#send')
      ].map(control => control.boundingBox())
    );
  const idleBounds = await controlBounds();
  await page.evaluate(() => {
    window.captureArrival = true;
  });
  await draft(page).fill(first);
  await send.click();
  const pending = page.getByRole('article', {
    name: 'Unconfirmed user message',
    exact: true
  });
  await pending.waitFor();
  const outgoing = await pending.elementHandle();
  assert.deepEqual(
    await arrivals(),
    ['user'],
    'Send animates before the model is released'
  );
  assert.equal(await assistant.count(), 0);
  assert.equal(
    await pending.textContent(),
    first,
    'No delivery label is painted in the bubble'
  );
  await screenshot('outgoing-pending');
  await pending.evaluate(row =>
    row.getAnimations().forEach(animation => animation.finish())
  );
  await aligned(pending);
  await status(page, 'Receiving reply');
  await comet.waitFor();
  const bounds = await comet.boundingBox();
  const [bar] = idleBounds;
  assert.ok(
    bounds.x >= bar.x - 1 &&
      bounds.x + bounds.width <= bar.x + bar.width + 1 &&
      bounds.width >= bar.width - 2 &&
      bounds.height > 0 &&
      bounds.height <= 4 &&
      Math.abs(bounds.y + bounds.height - bar.y - bar.height) <= 1,
    'The comet stays on the chat header divider'
  );
  assert.deepEqual(
    await controlBounds(),
    idleBounds,
    'The comet does not move header controls, history, or the composer'
  );
  const trail = () =>
    comet.evaluate(el => {
      const style = getComputedStyle(el, '::after');
      const track = getComputedStyle(el);
      return {
        position:
          style.transform === 'none'
            ? 0
            : new DOMMatrixReadOnly(style.transform).m41,
        duration: style.animationDuration,
        timing: style.animationTimingFunction,
        iterations: style.animationIterationCount,
        painted: [track, style].some(
          layer =>
            parseFloat(layer.height) > 0 &&
            parseFloat(layer.width) > 0 &&
            layer.content !== 'none' &&
            (layer.backgroundImage !== 'none' ||
              layer.backgroundColor !== 'rgba(0, 0, 0, 0)')
        )
      };
    });
  const running = await trail();
  assert.deepEqual(
    [running.duration, running.timing, running.iterations],
    ['2.2s', 'linear', 'infinite']
  );
  await eventually(async () => {
    const {position} = await trail();
    return Math.abs(position - running.position) > 1;
  }, 'The comet trail moves along the divider');
  assert.equal(
    await page.locator('.tool-live').count(),
    0,
    'A tool-free reply does not add timeline activity'
  );
  await page.emulateMedia({reducedMotion: 'reduce'});
  assert.equal(await comet.isVisible(), true);
  const steady = await trail();
  assert.ok(steady.painted, 'Reduced motion keeps a painted accent line');
  assert.equal(
    await comet.evaluate(el => el.getAnimations({subtree: true}).length),
    0,
    'Reduced motion does not animate the accent line'
  );
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await status(page, 'Receiving reply');
  assert.equal(
    await page
      .getByRole('status')
      .filter({hasText: /^Receiving reply$/})
      .count(),
    1
  );
  assert.equal(await button(page, 'Steer').isVisible(), true);
  assert.equal(await button(page, 'Steer').isEnabled(), false);
  assert.equal(await page.locator('#notice').textContent(), '');
  await actions.click();
  assert.equal(await button(page, 'Stop').isVisible(), true);
  await screenshot('topic-actions');
  await actions.click();
  await screenshot('reply-in-progress');
  assert.equal(
    (
      await fetch(`${process.env.CHANNELS_TEST_MODEL}/release`, {
        method: 'POST'
      })
    ).status,
    204
  );
  await assistant
    .locator('strong')
    .filter({hasText: /^Fixture reply$/})
    .waitFor();
  await assistant
    .getByRole('listitem')
    .filter({hasText: /^Verified list item$/})
    .waitFor();
  await status(page, 'Ready');
  assert.equal(await pending.count(), 0);
  assert.ok(
    await user.evaluate((row, previous) => row === previous, outgoing),
    'The exact echo settles the existing bubble'
  );
  assert.deepEqual(await arrivals(), ['user', 'assistant']);
  await aligned(user);
  assert.ok(
    await feed.evaluate(
      el => el.scrollHeight - el.scrollTop - el.clientHeight > 0
    ),
    'A tall send can be read by scrolling down without extra room'
  );
  await screenshot('incoming-reply');
  await page.locator('#thread').evaluate(thread => {
    for (const animation of thread.getAnimations({subtree: true}))
      animation.finish();
    window.captureArrival = false;
  });
  assert.equal(
    await user.locator(':scope > p:not(.file-note)').textContent(),
    first,
    'User Markdown must remain literal'
  );
  assert.equal(await draft(page).inputValue(), '');
  assert.equal(await comet.isVisible(), false);
  assert.equal(await page.locator('details.tool-trace').count(), 0);
  assert.equal(await page.locator('#notice').textContent(), '');
  assert.ok(
    continued,
    'The timeline must follow a stock cursor to include older rows'
  );

  await actions.click();
  await button(page, 'Topic settings').click();
  const settingsBack = button(page, 'Back');
  assert.deepEqual(
    await settingsBack.evaluate(el => {
      const style = getComputedStyle(el);
      return [
        style.paddingInlineStart,
        style.paddingInlineEnd,
        el.getBoundingClientRect().height
      ];
    }),
    ['6px', '6px', 44]
  );
  await screenshot('topic-settings-back');
  if (desktop) {
    const background = () =>
      settingsBack.evaluate(el => getComputedStyle(el).backgroundColor);
    const resting = await background();
    await settingsBack.hover();
    const hovered = await background();
    assert.notEqual(hovered, resting);
    await screenshot('topic-settings-back-hover');
    await page.mouse.down();
    assert.notEqual(await background(), hovered);
    await screenshot('topic-settings-back-pressed');
    await page.mouse.up();
  } else await settingsBack.tap();
  await settingsBack.waitFor({state: 'hidden'});
  assert.equal(page.url(), bookmark);
  await actions.click();
  await button(page, 'Topic settings').click();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  const separator = page.getByRole('separator', {name: 'Fresh context'});
  await separator.waitFor();
  await status(page, 'Ready');
  assert.equal(page.url(), bookmark);
  assert.equal(
    await user.locator(':scope > p:not(.file-note)').textContent(),
    first
  );
  assert.deepEqual(
    await arrivals(),
    ['user', 'assistant'],
    'Start fresh does not replay motion'
  );
  const scrollTop = () => feed.evaluate(node => node.scrollTop);
  const bottomGap = () =>
    feed.evaluate(
      node => node.scrollHeight - node.clientHeight - node.scrollTop
    );
  const heldImages = new Map();
  let holdImages = true;
  for (const name of ['fixture.png', 'fixture.jpg']) {
    await page.route(`**/media/outputs/**/${name}`, async route => {
      if (holdImages)
        await new Promise(resolve => heldImages.set(name, resolve));
      await route.continue();
    });
  }
  await feed.evaluate(el => {
    el.scrollTop = 80;
  });
  const readingPosition = await scrollTop();
  assert.equal(
    readingPosition,
    80,
    'The fixture has enough history to scroll back'
  );
  await draft(page).fill('Timeline second turn');
  assert.equal(
    await scrollTop(),
    readingPosition,
    'Editing the draft leaves the reader in history'
  );
  if (desktop) await draft(page).press('Enter');
  else await send.tap();
  await status(page, 'Receiving reply');
  const second = feed
    .locator('article[data-role=user]')
    .filter({hasText: 'Timeline second turn'});
  await aligned(second);
  const originalSize = page.viewportSize();
  await page.setViewportSize({
    ...originalSize,
    height: originalSize.height - (desktop ? 100 : 250)
  });
  await aligned(second);
  await page.setViewportSize(originalSize);
  await aligned(second);
  assert.equal(
    await draft(page).evaluate(el => el === document.activeElement),
    true,
    'Send leaves focus in the draft'
  );
  assert.equal(
    (
      await fetch(`${process.env.CHANNELS_TEST_MODEL}/release-reply`, {
        method: 'POST'
      })
    ).status,
    204
  );
  await eventually(
    async () => (await assistant.count()) === 2,
    'new context received a separate assistant reply'
  );
  await status(page, 'Ready');
  await aligned(user.last());
  assert.deepEqual(await arrivals(), [
    'user',
    'assistant',
    'user',
    'assistant'
  ]);
  const releaseImage = async name => {
    const release = await eventually(
      () => heldImages.get(name),
      `${name} was requested`
    );
    release();
    const image = feed.getByRole('img', {name, exact: true});
    await eventually(
      () => image.evaluate(el => el.naturalWidth > 0),
      `${name} decoded`
    );
  };
  await releaseImage('fixture.png');
  await aligned(user.last());
  // Use a real gesture so the test exercises the browser's scroll ownership.
  const {x, y, width, height} = await feed.boundingBox();
  const anchoredPosition = await scrollTop();
  await feed.evaluate(el => {
    window.manualScrollEnded = new Promise(resolve =>
      el.addEventListener('scrollend', resolve, {once: true})
    );
  });
  if (desktop) {
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.wheel(0, -70);
  } else {
    const cdp = await context.newCDPSession(page);
    const start = {x: Math.round(x + width / 2), y: Math.round(y + height / 3)};
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [start]
    });
    for (const dy of [30, 60, 90])
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{x: start.x, y: start.y + dy}]
      });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: []
    });
    await cdp.detach();
  }
  await eventually(
    async () => (await scrollTop()) < anchoredPosition - 10,
    'Earlier messages remain reachable by scrolling up'
  );
  await feed.evaluate(async () => {
    await window.manualScrollEnded;
  });
  const pausedPosition = await scrollTop();
  await feed.evaluate(el => {
    el.scrollTop = el.scrollHeight;
  });
  await aligned(user.last());
  await feed.evaluate((el, position) => {
    el.scrollTop = position;
  }, pausedPosition);
  await releaseImage('fixture.jpg');
  assert.equal(
    await scrollTop(),
    pausedPosition,
    'Delayed media must not pull a reader down'
  );
  holdImages = false;
  await feed.evaluate(el => {
    el.scrollTop = 80;
  });
  await page.emulateMedia({reducedMotion: 'reduce'});
  await draft(page).fill(
    'Timeline reduced-motion turn' +
      '\nRetain the current reading position.'.repeat(24)
  );
  if (desktop) await draft(page).press('Enter');
  else await send.tap();
  await eventually(
    async () => (await assistant.count()) === 3,
    'reduced motion preserves both messages'
  );
  await status(page, 'Ready');
  await aligned(user.last());
  const rows = await page
    .getByRole('region', {name: 'Message history'})
    .locator('article, [role="separator"]')
    .evaluateAll(rows =>
      rows.map(row =>
        row.dataset.role === 'user'
          ? (row.querySelector(':scope > p:not(.file-note)')?.textContent ?? '')
          : row.textContent
      )
    );
  assert.deepEqual(
    rows.map(row => row.trim().split('\n')[0]),
    [
      first.split('\n')[0],
      'Fixture reply',
      'Fresh context',
      'Timeline second turn',
      'Fixture reply',
      'Timeline reduced-motion turn',
      'Fixture reply'
    ]
  );
  assert.deepEqual(
    await arrivals(),
    ['user', 'assistant', 'user', 'assistant'],
    'Reduced motion skips both arrivals'
  );
  await page.emulateMedia({reducedMotion: 'no-preference'});
  const initialHeader = await header.boundingBox();
  assert.equal(initialHeader.y, 0);
  await feed.evaluate(el => {
    el.scrollTop = el.scrollHeight;
  });
  const bottom = await scrollTop();
  assert.ok(bottom > 0, 'The transcript has room to scroll');
  const viewport = await feed.evaluate(el => el.clientHeight);
  await page.evaluate(() => document.activeElement.blur());
  assert.equal(
    await page.evaluate(() => document.activeElement === document.body),
    true
  );
  const chatKeyReserved = (target, init = {}) =>
    target.evaluate(
      (el, options) =>
        !el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'PageUp',
            bubbles: true,
            cancelable: true,
            ...options
          })
        ),
      init
    );
  const body = page.locator('body');
  assert.equal(
    await chatKeyReserved(body, {shiftKey: true}),
    false,
    'Modified paging stays with the browser'
  );
  if (desktop) {
    assert.ok(bottom > viewport, 'The transcript can scroll one full viewport');
    await page.keyboard.press('PageUp');
    assert.ok(
      Math.abs((await scrollTop()) - (bottom - viewport)) <= 1,
      'Unfocused Chat scrolls one viewport up'
    );
    await page.keyboard.press('PageDown');
    assert.ok(
      Math.abs((await scrollTop()) - bottom) <= 1,
      'Unfocused Chat returns to the bottom'
    );
  } else {
    assert.equal(
      await chatKeyReserved(body),
      false,
      'Compact Chat does not override native paging'
    );
  }
  for (const target of [draft(page), button(page, 'Topic actions'), feed]) {
    assert.equal(
      await chatKeyReserved(target),
      false,
      'Wings leaves controls and the focused feed to the browser'
    );
  }
  await feed.focus();
  await page.keyboard.press('PageUp');
  await eventually(
    async () => (await scrollTop()) < bottom,
    'PageUp scrolls the transcript'
  );
  assert.deepEqual(
    await header.boundingBox(),
    initialHeader,
    'Header stays at the viewport top during scrolling'
  );
  assert.equal(
    await page.evaluate(() => window.scrollY),
    0,
    'Only the transcript scrolls'
  );
  await screenshot('scrolled-chat');
  if (desktop) {
    await page.keyboard.press('Home');
    await eventually(
      async () => (await scrollTop()) === 0,
      'Home reaches the start of the transcript'
    );
    await button(page, 'New topic').click();
    await page
      .getByRole('textbox', {name: 'Topic name'})
      .fill('Second layout topic');
    await button(page, 'Create topic').click();
    await status(page, 'Ready');
    const other = button(page, 'Second layout topic');
    assert.equal(await other.getAttribute('aria-current'), 'true');
    assert.deepEqual(await rail.boundingBox(), initialRail);
    await topic.focus();
    await page.keyboard.press('Enter');
    await status(page, 'Ready');
    assert.equal(page.url(), bookmark);
    assert.equal(await topic.getAttribute('aria-current'), 'true');
    assert.equal(await other.getAttribute('aria-current'), null);
    await eventually(
      async () => (await bottomGap()) <= 1,
      'Switching topics opens at the latest message'
    );
    await screenshot('switched-topic');
  } else {
    await back.click();
    await topic.click();
    await status(page, 'Ready');
    await eventually(
      async () => (await bottomGap()) <= 1,
      'Reopening from phone Topics opens at the latest message'
    );
  }
  assert.equal(
    await feed.evaluate(node => node === document.activeElement),
    true,
    'Topic activation keeps its existing focus'
  );
  const latestInView = (tab = page) =>
    tab.locator('#thread > :last-child').evaluate(row => {
      const viewport = row.closest('#feed').getBoundingClientRect();
      const bounds = row.getBoundingClientRect();
      return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
    });
  heldImages.clear();
  holdImages = true;
  await page.reload();
  await status(page, 'Ready');
  assert.ok(
    (await bottomGap()) <= 1 && (await latestInView()),
    'Reload shows the latest reply before media decodes'
  );
  assert.equal(
    await page.evaluate(() => document.activeElement === document.body),
    true,
    'Reload does not move focus'
  );
  const unloadedBottom = await scrollTop();
  await releaseImage('fixture.png');
  await eventually(
    async () =>
      (await scrollTop()) > unloadedBottom &&
      (await bottomGap()) <= 1 &&
      (await latestInView()),
    'Initial media growth keeps the latest reply in view'
  );
  await feed.evaluate(el => {
    el.scrollTop = 80;
  });
  const beforeLateImage = await scrollTop();
  await releaseImage('fixture.jpg');
  assert.equal(
    await scrollTop(),
    beforeLateImage,
    'Initial media no longer pulls the reader down after scrolling up'
  );
  for (const name of heldImages.keys())
    await page.unroute(`**/media/outputs/**/${name}`);

  const direct = await context.newPage();
  try {
    await direct.goto(bookmark);
    await status(direct, 'Ready');
    await eventually(
      () => latestInView(direct),
      'A direct bookmark shows the latest reply'
    );
    assert.equal(
      await direct.evaluate(() => document.activeElement === document.body),
      true,
      'A direct bookmark does not move focus'
    );
  } finally {
    await direct.close();
  }

  omitOlder = true;
  await page.reload();
  await separator.waitFor();
  await status(page, 'Ready');
  assert.equal(await user.count(), 2);
  assert.deepEqual(await arrivals(), [], 'Initial history stays still');
  for (const name of heldImages.keys()) {
    const image = feed.getByRole('img', {name, exact: true});
    await eventually(
      () => image.evaluate(el => el.naturalWidth > 0),
      `${name} decoded before paging`
    );
  }
  await page.evaluate(() => document.fonts.ready);
  await feed.evaluate(
    el =>
      new Promise(resolve => {
        el.scrollTop = 80;
        // Let scroll and layout settle before a separate history refresh.
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })
  );
  assert.equal(await feed.getAttribute('data-follow-bottom'), null);
  assert.equal(
    await scrollTop(),
    80,
    'In-place paging is exercised from older history'
  );
  assert.ok(
    (await bottomGap()) > 1,
    'The reader is away from the bottom before paging'
  );
  const firstVisible = user.first();
  const earlierY = (await firstVisible.boundingBox()).y;
  omitOlder = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await eventually(
    async () => (await user.count()) === 3,
    'An older stock page restores the omitted row'
  );
  await status(page, 'Ready');
  assert.deepEqual(
    await arrivals(),
    [],
    'An older page inserted into live history stays still'
  );
  await eventually(
    async () => Math.abs((await user.nth(1).boundingBox()).y - earlierY) <= 1,
    'An older page preserves the visible reading position'
  );
  await button(page, 'Search').click();
  const searchHeader = await page
    .locator('#workspace .work-head')
    .boundingBox();
  assert.equal(searchHeader.y, 0);
  assert.equal(
    searchHeader.height,
    initialHeader.height,
    'Chat and Search share the navigation bar height'
  );
  await screenshot('search');
  await page.getByRole('searchbox').fill('Timeline first turn');
  await button(page, 'Find messages').click();
  await page.getByRole('button', {name: /Timeline first turn/}).click();
  await eventually(
    () => user.first().evaluate(row => row === document.activeElement),
    'Search jumps to and focuses the old message'
  );
  await screenshot('preserved-history');
  const hideTopics = button(page, 'Hide Topics'),
    showTopics = button(page, 'Show Topics');
  if (desktop) {
    const toggle = page.locator('#topics-toggle');
    const screen = page.getByRole('main');
    const stream = page.locator('#thread');
    const assertToggleLayout = async expanded => {
      const header = page.locator('.chat-head');
      const box = await header.boundingBox();
      const railBox = expanded ? await rail.boundingBox() : null;
      const target = await toggle.boundingBox();
      const glyph = await page.locator('#heading-emoji').boundingBox();
      const title = await heading.boundingBox();
      const action = await search.boundingBox();
      assert.equal(box.x, expanded ? railBox.x + railBox.width + 1 : 0);
      assert.equal(box.y, 0, 'Chat header stays pinned to the top');
      assert.deepEqual(
        [target.x - box.x, target.width, target.height],
        [32, 44, 44]
      );
      assert.ok(
        Math.abs(target.y - action.y) < 0.05,
        'Toggle and actions share a vertical center'
      );
      const transcript = await stream.boundingBox();
      const center = (glyph.x + title.x + title.width) / 2;
      assert.ok(
        Math.abs(center - (transcript.x + transcript.width / 2)) < 1,
        'The topic glyph and title are centered over the conversation'
      );
      assert.ok(
        target.x + target.width < glyph.x && title.x + title.width < action.x,
        'Toggle, title, and actions do not overlap'
      );
    };
    await feed.evaluate(el => {
      el.scrollTop = 80;
    });
    const position = await scrollTop();
    assert.ok(
      position > 0,
      'Collapse is exercised while reading earlier messages'
    );
    const measure = (await stream.boundingBox()).width;
    const viewport = page.viewportSize();
    const unsent = 'Keep this unsent draft';
    await message.fill(unsent);
    await rail.getByRole('button').last().focus();
    await page.keyboard.press('Tab');
    await eventually(
      () => hideTopics.evaluate(el => el.matches(':focus-visible')),
      'Tab reaches the visible Topics toggle'
    );
    await assertToggleLayout(true);
    assert.equal(await toggle.getAttribute('aria-controls'), 'topics');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await toggle.getAttribute('title'), 'Hide Topics');
    await page.keyboard.press('Space');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await toggle.getAttribute('title'), 'Show Topics');
    assert.equal(
      await showTopics.evaluate(el => el.matches(':focus-visible')),
      true
    );
    assert.equal(await rail.isVisible(), false);
    assert.equal(await button(page, 'New topic').isVisible(), false);
    assert.equal(await button(page, 'App settings').isVisible(), false);
    await assertToggleLayout(false);
    assert.equal(
      await screen.evaluate(el => getComputedStyle(el).borderInlineStartWidth),
      '0px'
    );
    assert.deepEqual(await screen.boundingBox(), {x: 0, y: 0, ...viewport});
    assert.equal((await stream.boundingBox()).width, measure);
    assert.equal(await scrollTop(), position);
    assert.equal(await message.inputValue(), unsent);
    assert.equal(page.url(), bookmark);
    await page.keyboard.press('Tab');
    const jumpLatest = button(page, 'Jump to latest');
    assert.ok(await jumpLatest.evaluate(el => el.matches(':focus-visible')));
    await page.keyboard.press('Tab');
    assert.equal(
      await search.evaluate(el => el === document.activeElement),
      true
    );
    await page.keyboard.press('Shift+Tab');
    assert.ok(await jumpLatest.evaluate(el => el.matches(':focus-visible')));
    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await showTopics.evaluate(el => el === document.activeElement),
      true
    );
    await page.keyboard.press('Enter');
    assert.equal(
      await hideTopics.evaluate(el => el.matches(':focus-visible')),
      true
    );
    assert.deepEqual(await rail.boundingBox(), initialRail);
    assert.equal(await topic.getAttribute('aria-current'), 'true');
    assert.equal(await scrollTop(), position);
    assert.equal(await message.inputValue(), unsent);
    await page.keyboard.press('Enter');
    await page.setViewportSize({width: 393, height: 851});
    await eventually(
      () => back.evaluate(el => el === document.activeElement),
      'Resizing transfers focus from the Topics toggle to Back to Topics'
    );
    assert.equal(await toggle.isVisible(), false);
    assert.equal(await message.inputValue(), unsent);
    await page.setViewportSize(viewport);
    await showTopics.waitFor();
    assert.equal(await rail.isVisible(), false);
    await page.setViewportSize({width: 393, height: 851});
    await back.waitFor();
    await back.focus();
    await page.keyboard.press('Enter');
    await topic.waitFor();
    assert.equal((await rail.boundingBox()).width, 393);
    assert.equal(await feed.isVisible(), false);
    await page.setViewportSize(viewport);
    assert.equal(await rail.isVisible(), true);
    assert.equal(await toggle.isVisible(), false);
    await topic.press('Enter');
    await status(page, 'Ready');
    await showTopics.waitFor();
    assert.equal(await message.inputValue(), unsent);
    assert.equal(page.url(), bookmark);
    await page.reload();
    await showTopics.waitFor();
    assert.equal(await rail.isVisible(), false);
    await showTopics.click();
    await page.reload();
    await hideTopics.waitFor();
    assert.equal(await rail.isVisible(), true);
    await page.setViewportSize({width: 741, height: viewport.height});
    await assertToggleLayout(true);
    await hideTopics.click();
    await assertToggleLayout(false);
    await page.setViewportSize({width: 740, height: viewport.height});
    await back.waitFor();
    await toggle.waitFor({state: 'hidden'});
  } else {
    assert.equal(await hideTopics.isVisible(), false);
    assert.equal(await showTopics.isVisible(), false);
  }
  scheduledLanding = true;
  await page.goto(`${bookmark}/scheduled/${scheduledEvent}`);
  await status(page, 'Ready');
  const scheduled = page.getByRole('article', {name: 'Scheduled result'});
  assert.equal(
    await scheduled.locator('header').textContent(),
    'Scheduled result',
    'A scheduled notification without a timestamp has no time or dot'
  );
  assert.ok(
    Math.abs(
      (await scheduled.boundingBox()).y - (await feed.boundingBox()).y
    ) <= 1,
    'A notification lands on its earlier row rather than the latest message'
  );
  assert.equal(
    await feed.evaluate(node => node !== document.activeElement),
    true,
    'A notification does not focus the feed'
  );
  return {
    bookmark: new URL(bookmark).hash,
    transcriptCursor: continued,
    rowsAfterFreshContext: rows.length,
    animated: ['user', 'assistant'],
    readingPosition,
    reducedMotion: 'no arrivals',
    reloadMotion: 'no arrivals'
  };
});
