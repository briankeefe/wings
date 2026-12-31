import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile, rename, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {
  button,
  createTopic,
  draft,
  eventually,
  origin,
  recentHistoryRecords,
  run,
  status
} from './browser.mjs';

await run('inbox', async ({context, page, screenshot}) => {
  const phone = process.argv[2] === 'phone';
  const viewport = {width: phone ? 412 : 1100, height: 615};
  await page.setViewportSize(viewport);
  const index = process.env.CHANNELS_INBOX_INDEX;
  const fault = join(dirname(index), 'fault');
  const stockReceipt = join(dirname(index), 'stock-boundary.jsonl');
  const topic = number => `topic-${number.toString(16).padStart(32, '0')}`;
  const session = number => `local-${number.toString(16).padStart(64, '0')}`;
  const row = number => page.locator(`[data-topic-id="${topic(number)}"]`);
  const excerpt = number => row(number).locator('.topic-preview');
  const time = number => row(number).locator('time');
  const unread = number => row(number).locator('.unread-mark');
  const nav = page.getByRole('navigation', {name: 'Topics', exact: true});
  const pendingPreviews = nav.locator('[data-preview-pending]');
  const gear = button(page, 'App settings');
  const appearance = page.locator('.settings-row').filter({
    has: page.getByRole('heading', {name: 'Appearance', exact: true})
  });
  const preference = appearance.getByRole('switch', {
    name: 'Show topic previews'
  });
  const pins = nav.getByRole('heading', {name: 'Pinned', exact: true});
  const recent = nav.getByRole('heading', {name: 'Recent', exact: true});
  const start = `${origin}/#/topics`;
  const request = [];
  const refused = new Map();
  const previewReplies = new Map();
  let wire;
  let lists = 0;
  let listed;
  let previewGate;
  await page.addInitScript(() => {
    const timings = (window.inboxTimings = {});
    const target = '[data-topic-id="topic-00000000000000000000000000000001"]';
    new MutationObserver(() => {
      const row = document.querySelector(target);
      if (row?.querySelector('.topic-name').textContent)
        timings.title ??= performance.now();
      if (row?.querySelector('.topic-preview').textContent)
        timings.excerpt ??= performance.now();
      if (row?.hasAttribute('data-preview-pending'))
        timings.pending ??= performance.now();
    }).observe(document, {
      attributeFilter: ['data-preview-pending'],
      childList: true,
      subtree: true
    });
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (raw) {
      const frame = JSON.parse(raw);
      if (frame.method === 'topic.previews' && frame.params.targets.length)
        timings.request ??= performance.now();
      return send.call(this, raw);
    };
  });
  const timings = () =>
    page.evaluate(() =>
      Object.fromEntries(
        Object.entries(window.inboxTimings).map(([key, ms]) => [
          key,
          Math.round(ms)
        ])
      )
    );
  await page.routeWebSocket('**/api/ws?*', browser => {
    wire = browser.connectToServer();
    const stock = wire;
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      request.push(frame);
      stock.send(raw);
    });
    stock.onMessage(async raw => {
      const frame = JSON.parse(raw);
      if (frame.result?.topics) {
        listed = frame.result.topics;
        lists++;
      }
      if (Array.isArray(frame.result?.previews)) {
        previewReplies.set(frame.id, frame.result.previews);
        if (previewGate && frame.result.previews.length) {
          const gate = previewGate;
          previewGate = undefined;
          if ((await gate.promise) === 'refuse')
            return browser.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: frame.id,
                error: {code: -32000, message: 'Preview refused'}
              })
            );
        }
      }
      if (typeof frame.id === 'string' && frame.id.startsWith('fixture:'))
        refused.set(frame.id, frame.error?.data?.reason);
      else browser.send(raw);
    });
  });
  const previewRequests = () =>
    request.filter(
      frame => frame.method === 'topic.previews' && frame.params.targets.length
    );
  const matches = (number, value) =>
    eventually(
      async () => (await excerpt(number).textContent()) === value,
      `Expected topic ${number} preview: ${value}`
    );
  const assertPrivate = async () => {
    assert.equal(await nav.locator('.topic-preview:not(:empty)').count(), 0);
    assert.equal(await pendingPreviews.count(), 0);
    assert.doesNotMatch(
      await nav.ariaSnapshot(),
      /shortlist|brief|nearby|digest is ready/
    );
  };
  const openAppearance = async () => {
    await gear.click();
    await preference.scrollIntoViewIfNeeded();
  };
  const closeSettings = () => page.locator('#app-back').click();
  const checked = () => preference.getAttribute('aria-checked');
  const titles = () =>
    nav.locator('.topic-row:not([hidden]) > button').evaluateAll(rows =>
      rows.map(row => {
        const rect = row.getBoundingClientRect();
        const title = row.querySelector('.topic-name').getBoundingClientRect();
        const glyph = row
          .querySelector('[data-channel-icon]')
          .getBoundingClientRect();
        return {
          height: rect.height,
          titleX: title.left - rect.left,
          titleY: title.top - rect.top,
          titleCenter: (title.top + title.bottom) / 2 - rect.top,
          glyphX: glyph.left - rect.left,
          glyphCenter: (glyph.top + glyph.bottom) / 2 - rect.top
        };
      })
    );
  const assertAligned = async (expanded, off) => {
    const geometry = await titles();
    assert.equal(geometry.length, expanded.length);
    for (const [i, row] of geometry.entries()) {
      assert.equal(row.titleX, expanded[i].titleX);
      assert.equal(row.glyphX, expanded[i].glyphX);
      assert.ok(Math.abs(row.glyphCenter - row.height / 2) < 1);
      if (off) {
        assert.equal(row.height, 44);
        assert.ok(Math.abs(row.titleCenter - row.height / 2) < 2);
      } else {
        assert.equal(row.titleY, expanded[0].titleY);
        assert.ok(row.titleCenter < row.height / 2);
      }
    }
  };
  const captures = async name => {
    await nav.evaluate(el => (el.scrollTop = 0));
    await page.mouse.move(viewport.width - 1, viewport.height - 1);
    await screenshot(name);
    if (phone) {
      await page.setViewportSize({...viewport, width: 320});
      await screenshot(`${name}-320`);
      await page.setViewportSize(viewport);
    }
  };
  const matched = process.env.CHANNELS_INBOX_MATCHED === '1';
  if (matched) {
    await page.goto(start);
    await row(1).waitFor();
    await matches(4, 'Morning brief is ready.');
    await matches(9, 'Restore drill is the last step.');
    assert.equal(
      await excerpt(1).textContent(),
      '',
      'Baseline omits linked prose'
    );
    await page.evaluate(() => document.fonts.ready);
    await captures('before');
    await button(page, 'Inbox previews').click();
    await assertPrivate();
    await captures('before-off');
    await button(page, 'Inbox previews').click();
    await page.goto('about:blank');
    const response = await fetch(
      `${process.env.CHANNELS_TEST_MODEL}/wings-release/candidate`
    );
    assert.equal(response.status, 204);
    await eventually(async () => {
      try {
        return (await context.request.get(`${origin}/api/auth/me`)).ok();
      } catch {
        return false;
      }
    }, 'Candidate proxy serves the same signed-in origin');
  }

  request.length = 0;
  await writeFile(fault, 'inbox-hold');
  await page.goto(start);
  await nav.waitFor();
  await row(4).waitFor();
  const held = await eventually(async () => {
    try {
      const [receipt] = (await readFile(stockReceipt, 'utf8'))
        .trim()
        .split('\n');
      return JSON.parse(receipt);
    } catch {
      return false;
    }
  }, 'Cold visible Inbox reaches the stock transcript lane');
  assert.deepEqual(held, {
    method: 'session.transcript',
    params: {
      session_id: session(1),
      order: 'latest',
      limit: 6,
      inline_images: false
    }
  });
  const heldSocket = wire;
  const heldSince = performance.now();
  assert.equal(previewRequests().length, 1);
  assert.equal(await excerpt(1).textContent(), '');
  assert.equal(await nav.getByRole('heading', {name: 'Inbox'}).count(), 0);
  assert.equal(
    await nav.getByRole('button', {name: 'Inbox previews'}).count(),
    0
  );
  assert.equal(
    await nav.getByRole('button', {name: 'Pinned', exact: true}).count(),
    0
  );
  assert.equal(await pins.isVisible(), true);
  assert.equal(await recent.isVisible(), true);
  await eventually(
    async () => (await unread(4).textContent()).trim() === '1 unread',
    'Cold cron unread state'
  );
  const loadingTitles = await titles();
  await assertAligned(loadingTitles, false);
  const beforeList = lists;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await eventually(
    () => lists > beforeList,
    'Listing still completes while preview is held'
  );
  // This must outlast both old deadlines while real stock's answer is parked.
  await delay(6500);
  const heldMs = Math.round(performance.now() - heldSince);
  assert.equal(wire, heldSocket, 'A slow preview must not replace the socket');
  assert.equal(
    previewRequests().length,
    1,
    'No other preview queues behind it'
  );
  assert.equal(await excerpt(1).textContent(), '');
  await row(1).and(pendingPreviews).waitFor();
  await assertAligned(loadingTitles, false);
  assert.equal(await row(1).getAttribute('aria-description'), null);
  const delayedTiming = await timings();
  assert.ok(delayedTiming.pending - delayedTiming.request >= 140);
  await page.evaluate(() => document.fonts.ready);
  await captures('pending');
  await page.emulateMedia({forcedColors: 'active', reducedMotion: 'reduce'});
  await captures('pending-forced-colors');
  await page.emulateMedia({
    forcedColors: 'none',
    reducedMotion: 'no-preference'
  });
  const theme = name =>
    page
      .getByRole('group', {name: 'Fixed theme'})
      .getByRole('radio', {name, exact: true});
  await openAppearance();
  await theme('Mist').check();
  await closeSettings();
  await captures('pending-light');
  const stopped = previewRequests()[0].id;
  await openAppearance();
  await theme('Electric blue').check();
  await preference.click();
  await closeSettings();
  await eventually(
    () =>
      request.some(
        frame =>
          frame.method === 'topic.previews' && !frame.params.targets.length
      ),
    'Disabling previews stops the outstanding snapshot'
  );
  await writeFile(fault, '');
  await eventually(
    () => previewReplies.has(stopped),
    'Stopped snapshot settles'
  );
  assert.deepEqual(previewReplies.get(stopped), []);
  await assertPrivate();
  await captures('canceled');
  await openAppearance();
  await preference.click();
  await closeSettings();
  await matches(1, 'Three options made the shortlist.');
  await matches(2, 'Tray 2: Letter, not A4.');
  await matches(4, 'Morning brief is ready.');
  await matches(5, 'Kettle in stock nearby.');
  await matches(6, 'Hallway sensor is back online.');
  await matches(7, 'Review tacit, laconic, and equivocal.');
  await matches(8, '08:42 train: no transfer.');
  await matches(9, 'Restore drill is the last step.');
  assert.equal(await pendingPreviews.count(), 0);
  assert.equal(wire, heldSocket, 'Excerpts recover on the original socket');
  const completed = previewRequests().filter(frame => frame.id !== stopped);
  assert.equal(completed.length, 1, 'Cold visible rows return in one snapshot');
  const ids = completed[0].params.targets.map(([id]) => id);
  assert.equal(new Set(ids).size, ids.length, 'No duplicates in the snapshot');
  assert.equal(await unread(4).isVisible(), true);
  assert.match(await row(4).ariaSnapshot(), /1 unread/);
  assert.equal(
    await row(4).getAttribute('aria-description'),
    'Morning brief is ready.'
  );
  assert.doesNotMatch(
    await nav.innerHTML(),
    /first prompt|internal-trigger-private|Private job title|job_id:|unregistered-hidden-private|raw-markup-private|private shortlist|private settings|example\.invalid|printer\.conf/
  );
  assert.ok(
    !request.some(frame =>
      ['session.resume', 'topic.read'].includes(frame.method)
    ),
    'Showing a preview must not attach or read'
  );
  assert.ok(!ids.includes(topic(12)), 'Never request a below-fold row');
  assert.ok(
    !JSON.stringify(await recentHistoryRecords(page)).includes(
      'Kettle in stock nearby.'
    ),
    'Inbox-only content is not persisted as Chat history'
  );
  assert.equal(
    Math.round((await nav.boundingBox()).width),
    phone ? viewport.width : 220
  );
  await page.evaluate(() => document.fonts.ready);
  await assertAligned(loadingTitles, false);
  await captures('after');
  request.length = 0;
  await page.reload();
  const warmExcerpts = [
    [1, 'Three options made the shortlist.'],
    [2, 'Tray 2: Letter, not A4.'],
    [4, 'Morning brief is ready.']
  ];
  for (const [number, text] of warmExcerpts) await matches(number, text);
  assert.equal(previewRequests().length, 1, 'Fast cold load stays batched');
  const fastTiming = await timings();
  if (fastTiming.excerpt - fastTiming.request < 150)
    assert.equal(fastTiming.pending, undefined, 'Fast excerpts never flash');
  await captures('fast');

  const mixed = 'fixture:mixed-snapshot';
  wire.send(
    JSON.stringify({
      jsonrpc: '2.0',
      id: mixed,
      method: 'topic.previews',
      params: {
        targets: [
          [topic(1), session(99)],
          [session(99), session(99)],
          [topic(2), session(2)]
        ]
      }
    })
  );
  await eventually(
    () => previewReplies.has(mixed),
    'Mixed snapshot keeps only the authorized binding'
  );
  assert.deepEqual(previewReplies.get(mixed), [
    [topic(2), 'Tray 2: Letter, not A4.']
  ]);
  await row(10).scrollIntoViewIfNeeded();
  await matches(10, 'Preview unavailable');
  await row(11).scrollIntoViewIfNeeded();
  await matches(11, 'File attachment');
  assert.doesNotMatch(
    JSON.stringify([...previewReplies.values()]),
    /preview-fixture-report|Private fixture document|Offscreen-only reply|private\/report\.txt|Documents\/proof\.csv/
  );
  assert.equal(
    await row(10).getAttribute('aria-description'),
    'Preview unavailable'
  );
  await row(1).scrollIntoViewIfNeeded();

  const verifyDenied = async (name, params, reason) => {
    const id = `fixture:${name}`;
    wire.send(
      JSON.stringify({jsonrpc: '2.0', id, method: 'topic.preview', params})
    );
    await eventually(() => refused.has(id), `Stock proxy rejected ${name}`);
    assert.equal(refused.get(id), reason);
  };
  await verifyDenied(
    'unregistered',
    {session_id: session(99), target: session(99)},
    'topic_not_listed'
  );
  await verifyDenied(
    'other-binding',
    {session_id: topic(1), target: session(2)},
    'binding_changed'
  );
  await verifyDenied(
    'other-profile',
    {session_id: topic(1), target: session(1), profile: 'other'},
    'invalid_params'
  );

  const focusRefresh = async () => {
    const previous = lists;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await eventually(() => lists > previous, 'Authoritative listing arrived');
  };
  const cronTime = await time(4).getAttribute('datetime');
  await openAppearance();
  assert.equal(await checked(), 'true');
  await screenshot('appearance-on');
  await preference.press('Space');
  assert.equal(await checked(), 'false');
  assert.equal(
    await page
      .getByRole('switch', {name: 'Read recent conversations offline'})
      .getAttribute('aria-checked'),
    'false'
  );
  await screenshot('appearance-off');
  await closeSettings();
  await assertAligned(loadingTitles, true);
  await captures('after-off');
  await assertPrivate();
  assert.equal(await time(4).getAttribute('datetime'), cronTime);
  await openAppearance();
  const warmRequests = previewRequests().length;
  assert.deepEqual(
    await preference.evaluate(
      (control, numbers) => {
        control.click();
        return numbers.map(
          number =>
            document.querySelector(
              `[data-topic-id="topic-${number.toString(16).padStart(32, '0')}"] .topic-preview`
            ).textContent
        );
      },
      warmExcerpts.map(([number]) => number)
    ),
    warmExcerpts.map(([, text]) => text),
    'Re-enabling paints all verified excerpts in the same event turn'
  );
  await closeSettings();
  assert.equal(previewRequests().length, warmRequests);
  assert.equal(await pendingPreviews.count(), 0);
  await captures('warm');
  assert.equal(
    await row(4).getAttribute('aria-description'),
    'Morning brief is ready.'
  );
  assert.match(await unread(4).textContent(), /1 unread/);

  // Run the raster probe after the normal-scale cache and scroll assertions.
  // Compare the same glyphs with and without the clip at fractional scales.
  // Sample the bottom of the text run, away from the horizontal clip edges.
  const paint = async clip =>
    page.evaluate(
      async ({png, x, y, width, height}) => {
        const image = await createImageBitmap(
          new Blob([Uint8Array.from(atob(png), byte => byte.charCodeAt(0))]),
          x,
          y,
          width,
          height
        );
        const crop = document.createElement('canvas');
        crop.width = width;
        crop.height = height;
        crop.getContext('2d').drawImage(image, 0, 0);
        image.close();
        return crop.toDataURL();
      },
      {...clip, png: (await page.screenshot()).toString('base64')}
    );
  for (const zoom of [0.9, 0.95, 1.25]) {
    await page.evaluate(zoom => {
      document.documentElement.style.zoom = zoom;
    }, zoom);
    for (const [ink, text] of [
      [row(5).locator('.topic-name'), 'Shopping'],
      [excerpt(4), 'Morning brief is ready.']
    ]) {
      await eventually(async () => (await ink.textContent()) === text, text);
      const clip = await ink.evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const text = range.getBoundingClientRect();
        const x = Math.ceil(text.left) + 2;
        const y = Math.floor(text.y + text.height * 0.65);
        return {
          x,
          y,
          width: Math.floor(text.right) - x - 2,
          height: Math.ceil(text.bottom) - y + 1
        };
      });
      const actual = await paint(clip);
      await ink.evaluate(el => (el.style.overflow = 'visible'));
      const reference = await paint(clip);
      await ink.evaluate(el => el.style.removeProperty('overflow'));
      assert.equal(await ink.textContent(), text);
      assert.ok(
        actual === reference,
        `Descender ink is clipped in ${text} at ${zoom}`
      );
    }
  }
  await page.evaluate(() => {
    document.documentElement.style.removeProperty('zoom');
  });

  await openAppearance();
  await preference.click();
  await closeSettings();
  await assertPrivate();
  request.length = 0;
  await page.reload();
  await row(4).waitFor();
  await openAppearance();
  assert.equal(await checked(), 'false');
  await closeSettings();
  await assertPrivate();
  assert.equal(await time(4).getAttribute('datetime'), cronTime);

  const {
    CHANNELS_CACHE_HERMES: hermes,
    CHANNELS_CACHE_PROFILE: profile,
    CHANNELS_CACHE_PYTHON: python
  } = process.env;
  const publishCron = async key => {
    const event = JSON.parse(
      execFileSync(
        python,
        ['-B', fileURLToPath(new URL('./inbox.seed.py', import.meta.url)), key],
        {
          cwd: hermes,
          env: {...process.env, PYTHONPATH: hermes, HERMES_HOME: profile}
        }
      )
    );
    const projection = JSON.parse(await readFile(index, 'utf8'));
    projection.cron.push(event);
    projection.generated_at = Date.now() / 1000;
    await writeFile(`${index}.next`, JSON.stringify(projection));
    await rename(`${index}.next`, index);
    await focusRefresh();
    return new Date(event[2] * 1000).toISOString();
  };
  const newCronTime = await publishCron('b');
  await eventually(
    async () => (await time(4).getAttribute('datetime')) !== cronTime,
    'Fresh projected time replaces stale time with previews off'
  );
  assert.equal(await time(4).getAttribute('datetime'), newCronTime);
  await assertPrivate();
  assert.equal(previewRequests().length, 0);
  await openAppearance();
  await preference.click();
  assert.equal(await checked(), 'true');
  await closeSettings();
  await matches(4, 'New digest is ready.');
  assert.match(await unread(4).textContent(), /2 unread/);
  assert.equal(await time(4).getAttribute('datetime'), newCronTime);
  const latestCronTime = await publishCron('c');
  await matches(4, 'Fresh digest arrived.');
  assert.match(await unread(4).textContent(), /3 unread/);
  assert.equal(await time(4).getAttribute('datetime'), latestCronTime);

  const filtered = (previewGate = Promise.withResolvers());
  await page.reload();
  await row(4).waitFor();
  await openAppearance();
  assert.equal(await checked(), 'true');
  await closeSettings();
  assert.equal(await pins.isVisible(), true);
  assert.equal(await row(1).isVisible(), true);
  await assertAligned(loadingTitles, false);
  await row(1).and(pendingPreviews).waitFor();
  await button(page, 'Search topics').click();
  await assertPrivate();
  filtered.resolve();
  const search = page.getByRole('searchbox', {
    name: 'Search topics by name or recent message'
  });
  await search.fill('Printer');
  await row(2).waitFor();
  await assertPrivate();
  assert.equal(await pins.isVisible(), false);
  assert.equal(await recent.isVisible(), false);
  await search.press('Escape');
  assert.equal(await row(1).isVisible(), true);
  assert.equal(await row(2).isVisible(), true);
  assert.equal(await pins.isVisible(), true);
  await matches(1, 'Three options made the shortlist.');
  if (!phone) {
    await row(2).focus();
    await row(2).press('ArrowDown');
    assert.equal(
      await row(4).evaluate(el => el === document.activeElement),
      true,
      'ArrowDown crosses the Recent heading'
    );
  }
  for (const number of [1, 2]) {
    await row(number).click();
    await status(page, 'Ready');
    if (number === 1) await draft(page).fill('private-unsent-draft');
    await button(page, 'Topic actions').click();
    await button(page, 'Unpin topic').click();
    if (phone) await button(page, 'Back to Topics').click();
  }
  await eventually(
    async () => !(await pins.isVisible()) && !(await recent.isVisible()),
    'No empty headings after the last pin is removed'
  );
  await row(1).locator('.draft-mark').waitFor();
  await matches(1, 'Three options made the shortlist.');
  assert.equal(
    await row(1)
      .locator('.draft-mark')
      .evaluate(
        el =>
          el.getBoundingClientRect().height <=
          Math.ceil(parseFloat(getComputedStyle(el).lineHeight))
      ),
    true,
    'Draft stays on one line beside its excerpt'
  );
  assert.doesNotMatch(await nav.innerHTML(), /private-unsent-draft/);

  const delayed = (previewGate = Promise.withResolvers());
  await page.reload();
  await row(1).and(pendingPreviews).waitFor();
  const draftMark = row(1).locator('.draft-mark');
  await draftMark.waitFor();
  assert.equal(await row(1).getAttribute('aria-description'), 'Draft');
  await captures('pending-draft');
  const pendingDraft = await draftMark.boundingBox();
  delayed.resolve();
  await matches(1, 'Three options made the shortlist.');
  assert.equal(await pendingPreviews.count(), 0);
  assert.deepEqual(await draftMark.boundingBox(), pendingDraft);
  const settledTiming = await timings();

  if (phone) {
    await page.setViewportSize({width: 320, height: 615});
    const edges = await row(8).evaluate(el => {
      const rail = el.closest('nav').getBoundingClientRect();
      const button = el.getBoundingClientRect();
      return [
        button.left - rail.left,
        rail.right - button.right,
        el.querySelector('[data-channel-icon]').getBoundingClientRect().left -
          button.left
      ];
    });
    assert.deepEqual(
      edges,
      [0, 0, 14],
      'Phone rows are full width with inset content'
    );
  }
  await row(8).scrollIntoViewIfNeeded();
  if (phone) {
    await row(8).hover();
    assert.equal(
      await row(8).evaluate(el => getComputedStyle(el).backgroundColor),
      'rgba(0, 0, 0, 0)',
      'A retained hover does not paint on touch'
    );
  }
  const geometry = await row(8).evaluate(el => {
    const title = el.querySelector('.topic-name');
    return {
      truncated: title.scrollWidth > title.clientWidth,
      scrolls: el.scrollWidth > el.clientWidth
    };
  });
  assert.deepEqual(geometry, {truncated: true, scrolls: false});
  await openAppearance();
  await preference.click();
  await closeSettings();
  await assertPrivate();
  const compactDraft = row(1).locator('.draft-mark');
  assert.equal(await compactDraft.isVisible(), true);
  assert.equal(await row(1).getAttribute('aria-description'), 'Draft');
  assert.ok(
    Math.abs(
      (await compactDraft.boundingBox()).y -
        (await row(1).locator('.topic-name').boundingBox()).y
    ) < 5,
    'Draft shares the compact title line'
  );
  assert.deepEqual(
    await row(8).evaluate(el => {
      const title = el.querySelector('.topic-name');
      return {
        truncated: title.scrollWidth > title.clientWidth,
        scrolls: el.scrollWidth > el.clientWidth
      };
    }),
    geometry
  );
  await screenshot(phone ? '320-off' : '220-off');
  await openAppearance();
  await preference.click();
  await closeSettings();
  if (phone) await screenshot('320');
  await page.emulateMedia({forcedColors: 'active', reducedMotion: 'reduce'});
  await screenshot(phone ? '320-forced-colors' : '220-forced-colors');
  await page.emulateMedia({
    forcedColors: 'none',
    reducedMotion: 'no-preference'
  });

  await page.locator('#app-gear').click();
  const offlineReading = page.getByRole('switch', {
    name: 'Read recent conversations offline'
  });
  assert.equal(await offlineReading.getAttribute('aria-checked'), 'false');
  const offlineDrafts = page.getByRole('switch', {
    name: 'Keep drafts on this device'
  });
  await offlineDrafts.click();
  await eventually(
    async () => (await offlineDrafts.getAttribute('aria-checked')) === 'true',
    'Offline worker is registered without granting reading consent'
  );
  await page.locator('#app-back').click();
  const disconnectWorker = route =>
    route.request().serviceWorker()
      ? route.abort('internetdisconnected')
      : route.continue();
  const root = new RegExp(`^${origin}/(?:index\\.html)?$`);
  await context.route(root, disconnectWorker);
  await context.setOffline(true);
  await eventually(
    async () => (await nav.locator('.topic-preview:not(:empty)').count()) === 0,
    'Disconnect removes previews from DOM'
  );
  await assertPrivate();
  const cold = await context.newPage();
  await cold.goto(start);
  await cold.getByRole('heading', {name: 'Wings is offline'}).waitFor();
  assert.doesNotMatch(
    await cold.locator('body').innerText(),
    /shortlist|digest is ready|private-unsent-draft/
  );
  await cold.close();
  await context.unroute(root, disconnectWorker);
  await context.setOffline(false);
  await row(4).scrollIntoViewIfNeeded();
  await matches(4, 'Fresh digest arrived.');
  await row(4).click();
  await status(page, 'Ready');
  await button(page, 'Topic actions').click();
  await button(page, 'Topic settings').click();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  if (phone) await button(page, 'Back to Topics').click();
  await matches(4, '');
  assert.equal(await row(4).and(pendingPreviews).count(), 0);
  await verifyDenied(
    'previous-binding',
    {session_id: topic(4), target: session(4)},
    'binding_changed'
  );

  const modelGate = async path => {
    const response = await fetch(`${process.env.CHANNELS_TEST_MODEL}/${path}`, {
      method: 'POST'
    });
    assert.equal(response.status, 204);
  };
  const firstRecent = () =>
    nav.locator('#topic-rows button').first().getAttribute('data-topic-id');
  const lastListing = number =>
    listed.find(row => row.session_id === topic(number));
  await row(3).click();
  await status(page, 'Ready');
  await draft(page).fill('Steering late turn');
  await button(page, 'Send').click();
  await modelGate('wait-late');
  if (phone) await button(page, 'Back to Topics').click();
  await row(6).click();
  await status(page, 'Ready');
  await draft(page).fill('Submit a later Inbox topic');
  await button(page, 'Send').click();
  await page
    .locator('#thread')
    .getByText('Fixture reply', {exact: true})
    .waitFor();
  if (phone) await button(page, 'Back to Topics').click();
  await eventually(
    async () => (await firstRecent()) === topic(6),
    'Later submission leads while Build is running'
  );
  assert.equal(await row(3).locator('.running-mark').isVisible(), true);
  assert.equal(await row(3).and(pendingPreviews).count(), 0);
  await modelGate('release');
  await eventually(
    async () => (await firstRecent()) === topic(3),
    'Older submission moves up when its regular reply arrives'
  );
  await matches(3, 'Build finished. Checked file_name, 2 * 3 and ~5.');
  const {
    activity_at: completedAt,
    activity_event: event,
    last_active_at: submittedAt
  } = lastListing(3);
  const {activity_at: otherActivityAt, last_active_at: otherSubmittedAt} =
    lastListing(6);
  assert.ok(
    submittedAt < otherSubmittedAt,
    'Cache freshness still reflects submission order'
  );
  assert.ok(
    completedAt > otherActivityAt,
    'Displayed activity reflects completion order'
  );
  assert.match(event, /^reply:\d+$/);
  assert.equal(await time(3).textContent(), 'Now');
  await unread(3).waitFor();
  await screenshot('reply-activity');
  await row(3).click();
  await status(page, 'Ready');
  if (phone) await button(page, 'Back to Topics').click();
  await eventually(
    () =>
      lastListing(3).unread_count === 0 &&
      request.some(
        frame =>
          frame.method === 'topic.read' &&
          frame.params.session_id === topic(3) &&
          frame.params.event === event
      ),
    'Stock acknowledged the exact Inbox reply'
  );
  assert.equal(lastListing(3).activity_at, completedAt);
  assert.equal(lastListing(3).activity_event, event);
  assert.equal(
    await firstRecent(),
    topic(3),
    'Acknowledging does not move the topic down'
  );
  if (phone)
    await page.waitForFunction(
      () =>
        document.querySelector('#app[data-page="topics"]') &&
        !document.documentElement.matches(
          ':active-view-transition-type(chat-return)'
        )
    );
  await screenshot('activity-acknowledged');
  if (!phone) {
    const selected = row(3);
    const neighbor = row(6);
    await neighbor.hover();
    assert.equal(await selected.getAttribute('aria-current'), 'true');
    const active = await selected.boundingBox();
    const hovered = await neighbor.boundingBox();
    const seam = active.y + active.height;
    assert.equal(hovered.y, seam, 'Neighboring click targets meet');
    const x = active.x + Math.floor(active.width / 2);
    const strip = await page.screenshot({
      clip: {x: 0, y: seam - 3, width: x + 1, height: 6}
    });
    const {rail, pixels} = await page.evaluate(
      async ({png, x}) => {
        const image = await createImageBitmap(
          new Blob([Uint8Array.from(atob(png), byte => byte.charCodeAt(0))])
        );
        const canvas = new OffscreenCanvas(image.width, image.height);
        const ink = canvas.getContext('2d');
        ink.drawImage(image, 0, 0);
        const pixel = (x, y) =>
          [...ink.getImageData(x, y, 1, 1).data].join(',');
        return {
          rail: pixel(0, 0),
          pixels: Array.from({length: image.height}, (_, y) => pixel(x, y))
        };
      },
      {png: strip.toString('base64'), x}
    );
    const [selection, ...below] = pixels;
    assert.deepEqual(below.slice(0, 4), Array(4).fill(rail));
    assert.notEqual(selection, rail);
    assert.notEqual(pixels[5], rail, 'The hovered fill starts below the gap');
    assert.notEqual(selection, pixels[5]);
  }

  await createTopic(page, 'Idle unbound topic');
  await page.goto(start);
  const refusedBatch = (previewGate = Promise.withResolvers());
  await page.reload();
  await row(3).and(pendingPreviews).waitFor();
  const unbound = nav.getByRole('button', {name: 'Idle unbound topic'});
  await unbound.waitFor();
  assert.equal(await unbound.and(pendingPreviews).count(), 0);
  refusedBatch.resolve('refuse');
  await pendingPreviews.first().waitFor({state: 'detached'});
  await assertPrivate();
  await page.locator('#app-gear').click();
  await button(page, 'Sign out').click();
  await eventually(
    async () =>
      (await context.request.get(`${origin}/api/auth/me`)).status() === 401,
    'Sign-out rejects the stock session'
  );
  return {
    viewport,
    rail: phone ? null : 220,
    heldMs,
    delayedTiming,
    fastTiming,
    settledTiming,
    delayedReply: {
      submittedAt,
      completedAt,
      otherSubmittedAt,
      otherActivityAt,
      event,
      unreadAfterRead: lastListing(3).unread_count
    },
    checked: [
      'one cold snapshot for safe same-message prose and neutral refusal',
      'held stock read, opt-out cancellation, and same-socket recovery',
      'grace-gated static bar and stable Draft geometry through settlement',
      'delayed regular reply order and exact receipt without changing freshness',
      'literal prose next to matched emphasis',
      'warm toggle with zero requests, privacy and reload',
      'new projected event',
      'normalized paths and attachment metadata stay out of preview responses',
      'running and unbound rows, search cancellation, and refused batch cleanup',
      'aligned loaded and empty rows, compact titles, draft, and activity time',
      'binding refusals',
      'pins and filter',
      'offline and sign-out'
    ]
  };
});
