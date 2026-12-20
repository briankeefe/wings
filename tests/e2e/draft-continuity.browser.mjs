import assert from 'node:assert/strict';
import {
  button,
  checkBlockedReturn,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status
} from './browser.mjs';

await run('draft-continuity', async ({context, page, screenshot}) => {
  const key = 'channels.webapp.drafts.v1';
  const a = 'Draft continuity A',
    b = 'Draft continuity B';
  const textA = Array.from(
    {length: 22},
    (_, i) => `Planning line ${i + 1}`
  ).join('\n');
  const textB = 'Separate topic draft';
  const submissions = [];
  let steers = 0;
  let heldList;
  let holdSubmit = false,
    changedProfile = false;
  const phone = process.argv[2] === 'phone';
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    let describe, list;
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'runtime.describe') describe = frame.id;
      if (frame.method === 'topic.list') list = frame.id;
      if (frame.method === 'session.steer') steers++;
      if (frame.method === 'prompt.submit') {
        submissions.push(frame.params);
        if (holdSubmit) return;
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (heldList && list !== undefined && frame.id === list) {
        heldList.resolve(() => browser.send(raw));
        return;
      }
      if (changedProfile && frame.id === describe && frame.result?.profile_id) {
        frame.result.profile_id += '-different';
        return browser.send(JSON.stringify(frame));
      }
      browser.send(raw);
    });
  });
  const stored = () => page.evaluate(key => sessionStorage.getItem(key), key);
  const storedText = async () =>
    (JSON.parse(await stored())?.[1] ?? []).map(([, , value]) => value).sort();
  const message = draft(page),
    send = button(page, 'Send');
  const open = async name => {
    if (phone && (await page.locator('#topics-back').isVisible()))
      await page.locator('#topics-back').click();
    await button(page, name).click();
    await status(page, 'Ready');
  };
  const reload = async () => {
    await page.reload();
    await status(page, 'Ready');
  };
  const openSettings = async () => {
    await button(page, 'Topic actions').click();
    await button(page, 'Topic settings').click();
  };
  const composerView = () =>
    message.evaluate(el => ({
      start: el.selectionStart,
      end: el.selectionEnd,
      direction: el.selectionDirection,
      scroll: el.scrollTop
    }));
  const noComposerFocus = () =>
    message.evaluate(el => el !== document.activeElement);

  await createTopic(page, b);
  await message.fill(textB);
  await createTopic(page, a);
  const aUrl = page.url();
  await message.fill('Seed one reply for the quote fixture.');
  await send.click();
  const assistant = page
    .getByRole('article', {name: 'Assistant', exact: true})
    .last();
  await assistant.waitFor();
  await status(page, 'Ready');
  const actions = button(assistant, 'Message actions');
  await actions.press('Enter');
  await button(assistant, 'Reply').click();
  await page.locator('#reply-draft').waitFor();
  await message.fill(textA);
  const picker = page.waitForEvent('filechooser');
  await button(page, 'Attach files').click();
  await (
    await picker
  ).setFiles({
    name: 'private-draft-file.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('private attachment bytes')
  });
  await button(page, 'Remove private-draft-file.txt').waitFor();
  await message.focus();
  await message.evaluate(el => {
    el.setSelectionRange(150, 172, 'backward');
    el.scrollTop = 114;
  });
  const original = await composerView();
  assert.ok(original.scroll > 0, 'The textarea needs genuine inner scroll');
  await open(b);
  assert.equal(await message.inputValue(), textB);
  await open(a);
  assert.equal(await message.inputValue(), textA);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual(await composerView(), original);
  assert.ok(await noComposerFocus(), 'Opening a saved draft does not focus it');
  assert.ok(await page.locator('#reply-draft').isVisible());
  assert.ok(await button(page, 'Remove private-draft-file.txt').isVisible());

  await eventually(
    async () => (await storedText()).length === 2,
    'Both drafts saved'
  );
  assert.deepEqual(await storedText(), [textA, textB].sort());
  const raw = await stored();
  assert.doesNotMatch(
    raw,
    /private-draft-file|private attachment bytes|Seed one reply/
  );
  assert.equal(
    await page.evaluate(key => localStorage.getItem(key), key),
    null
  );
  await reload();
  assert.equal(await message.inputValue(), textA);
  assert.ok(await noComposerFocus());
  assert.equal(await page.locator('#reply-draft').isVisible(), false);
  assert.equal(await page.locator('#draft-images').isVisible(), false);
  assert.match(
    await page.locator('#notice').textContent(),
    /reply quote and attached files were not restored/i
  );
  assert.equal(await send.isEnabled(), false);
  await checkBlockedReturn(page);
  await screenshot('restored-review');
  await button(page, 'Use draft as shown').click();
  assert.equal(await send.isEnabled(), true);
  await open(b);
  assert.equal(await message.inputValue(), textB);
  assert.equal(submissions.length, 1, 'Restoring and reviewing cannot Send');

  await open(a);
  await openSettings();
  await button(page, 'Start fresh').click();
  await button(page, 'Confirm start fresh').click();
  await page.getByRole('separator', {name: 'Fresh context'}).waitFor();
  await reload();
  assert.equal(await message.inputValue(), textA);
  assert.equal(
    await send.isEnabled(),
    false,
    'Reload kept the original context fence'
  );
  await button(page, 'Use draft in this context').click();
  holdSubmit = true;
  await send.click();
  await eventually(
    () => submissions.length === 2,
    'An explicit Send reached the stock socket boundary'
  );
  await reload();
  assert.equal(
    await message.inputValue(),
    '',
    'Pending text cannot become a draft on reload'
  );
  assert.equal(
    submissions.length,
    2,
    'Reload did not retry the pending submission'
  );

  await open(b);
  await message.fill('');
  await reload();
  assert.equal(
    await message.inputValue(),
    '',
    'Clearing the textbox discards the draft'
  );
  await open(a);

  // The fixture has one stock identity. Change reported identity only, holding
  // verification long enough to check that the saved text is not painted early.
  await message.fill(textA);
  const auth = Promise.withResolvers(),
    authReached = Promise.withResolvers();
  await page.route('**/api/auth/me', async route => {
    authReached.resolve();
    await auth.promise;
    const response = await route.fetch();
    const identity = await response.json();
    await route.fulfill({
      response,
      json: {...identity, user_id: `${identity.user_id}-different`}
    });
  });
  await page.reload();
  await authReached.promise;
  assert.equal(await page.locator('#draft').inputValue(), '');
  auth.resolve();
  await status(page, 'Ready');
  assert.equal(await message.inputValue(), '');
  assert.equal(await stored(), null);
  await page.unroute('**/api/auth/me');
  await reload();
  assert.equal(await message.inputValue(), '');

  // Sessionless B keeps the synthetic profile check independent of receipts.
  await open(b);
  assert.equal(await message.inputValue(), '');
  await message.fill(textB);
  changedProfile = true;
  await reload();
  assert.equal(
    await message.inputValue(),
    '',
    'A changed profile cannot restore the same topic ID'
  );
  assert.equal(await stored(), null);
  changedProfile = false;
  await reload();
  await message.fill(textB);
  await eventually(stored, 'Saved before deleting the topic');
  await openSettings();
  await button(page, 'Delete topic').click();
  await button(page, 'Confirm').click();
  await page.waitForURL('**/#/topics');
  assert.deepEqual(await storedText(), []);
  await open(a);

  await message.fill(textA);
  await eventually(stored, 'Saved before quota failure');
  await page.evaluate(key => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key)
        throw new DOMException('Fixture quota', 'QuotaExceededError');
      return setItem.call(this, name, value);
    };
  }, key);
  await message.fill('Memory-only draft when storage is full');
  await eventually(
    async () => (await stored()) === null,
    'A failed overwrite removes stale saved text'
  );
  assert.equal(
    await message.inputValue(),
    'Memory-only draft when storage is full'
  );
  await reload();
  assert.equal(await message.inputValue(), '');

  await message.fill(textA);
  await eventually(stored, 'Saved before credential expiry');
  await context.clearCookies();
  await page.reload();
  await page.waitForURL(`${origin}/login**`);
  assert.equal(
    await stored(),
    null,
    'Expired credentials clear the tab drafts'
  );
  const login = await context.request.post(`${origin}/auth/password-login`, {
    headers: {Origin: origin},
    data: {
      provider: 'basic',
      username: 'fixture',
      password: process.env.CHANNELS_TEST_PASSWORD,
      next: '/'
    }
  });
  assert.equal(login.status(), 200);
  await page.goto(aUrl);
  await status(page, 'Ready');
  assert.equal(await message.inputValue(), '');

  // A fresh page in the same browser session cannot see this tab's draft.
  await message.fill(textA);
  await eventually(stored, 'Saved before sign-out');
  const peer = await context.newPage();
  await peer.goto(aUrl);
  await status(peer, 'Ready');
  assert.equal(await draft(peer).inputValue(), '');

  const deviceKey = 'channels.webapp.device-drafts.v1';
  const device = (tab = page) =>
    tab.evaluate(key => JSON.parse(localStorage.getItem(key)), deviceKey);
  const toggle = page.getByRole('switch', {name: 'Keep drafts on this device'});
  const toggleRecovery = async enabled => {
    if (phone && (await page.locator('#topics-back').isVisible()))
      await page.locator('#topics-back').click();
    await button(page, 'App settings').click();
    if (!enabled) page.once('dialog', dialog => dialog.accept());
    await toggle.click();
    await eventually(
      async () =>
        (await toggle.getAttribute('aria-checked')) === String(enabled),
      'The recovery setting changed'
    );
    await page.locator('#app-back').click();
  };
  assert.equal(await device(), null);
  const c = 'Unassigned note destination';
  await createTopic(page, c);
  const cUrl = page.url();
  const notePeer = await context.newPage();
  await notePeer.goto(cUrl);
  await status(notePeer, 'Ready');
  await toggleRecovery(true);
  await open(a);
  await eventually(
    async () => (await device()).rows[0]?.[2] === textA,
    'Opt-in saves existing text'
  );
  // This tab predates the opt-in. Neither draft owns the other one's text.
  const independent = 'Edited in the tab that was already open';
  await draft(peer).fill(independent);
  for (let i = 0; i < 2; i++) {
    await peer.reload();
    await status(peer, 'Ready');
    assert.equal(await draft(peer).inputValue(), independent);
    assert.equal((await device()).rows[0][2], textA);
  }
  await draft(peer).fill('');
  await peer.reload();
  await status(peer, 'Ready');
  assert.equal(await draft(peer).inputValue(), textA);
  // A transferred note owns its device revision even if this tab previously
  // kept an independent edit of the same topic.
  await draft(notePeer).fill(independent);
  await open(c);
  await message.fill(textB);
  await eventually(
    async () => (await device()).rows.some(row => row[2] === textB),
    'Both tabs have a draft for the destination'
  );
  await notePeer.reload();
  await status(notePeer, 'Ready');
  assert.equal(await draft(notePeer).inputValue(), independent);
  await draft(notePeer).fill('');
  await message.fill('');
  await eventually(
    async () => (await device()).rows.length === 1,
    'Both drafts cleared'
  );
  await open(a);
  await peer.close();
  if (phone) await page.locator('#topics-back').click();
  const row = button(page, a);
  assert.equal(await row.getAttribute('aria-description'), 'Draft');
  assert.ok(await row.getByText('Draft', {exact: true}).isVisible());
  assert.doesNotMatch(await row.innerText(), /Planning line/);
  await screenshot('draft-marker');
  await open(a);
  const second = await context.newPage();
  await second.goto(aUrl);
  await status(second, 'Ready');
  assert.equal(await draft(second).inputValue(), textA);
  const newer = 'Updated from the other window';
  await draft(second).fill(newer);
  await eventually(
    async () => (await device()).rows[0]?.[2] === newer,
    'The peer saved its edit'
  );
  await message.fill('Stale edit');
  await page.getByText(/Couldn’t update this device draft/).waitFor();
  assert.equal((await device()).rows[0][2], newer);
  await reload();
  assert.equal(await message.inputValue(), newer);

  // Another editor owns the device lock as this tab is torn down. Recovery
  // can finish the interrupted edit or clear, never replay a submission.
  const withWriter = async (tab, check) => {
    const acquired = Promise.withResolvers();
    const release = Promise.withResolvers();
    const hook = `holdWriter${++writerCount}`;
    await tab.exposeFunction(hook, () => {
      acquired.resolve();
      return release.promise;
    });
    const writer = tab.evaluate(
      ([key, hook]) => navigator.locks.request(key, () => window[hook]()),
      [deviceKey, hook]
    );
    await acquired.promise;
    try {
      await check();
    } finally {
      release.resolve();
      await writer;
    }
  };
  let writerCount = 0;
  for (const value of ['Unsaved edit at pagehide', '', newer]) {
    await withWriter(second, async () => {
      await message.fill(value);
      await page.reload();
    });
    await status(page, 'Ready');
    assert.equal(await message.inputValue(), value);
    await eventually(
      async () => ((await device()).rows[0]?.[2] ?? '') === value,
      'The interrupted device write settled'
    );
  }
  await second.close();

  // Sessionless C has no history preview. An authorized listing suffices
  // for writing offline, but never for execution.
  await context.setOffline(true);
  if (phone) await page.locator('#topics-back').click();
  await button(page, c).click();
  await message.fill(textB);
  assert.ok(await send.isDisabled());
  await eventually(
    async () => (await device()).rows.some(row => row[2] === textB),
    'Offline edits persist'
  );
  await message.fill('');
  await eventually(
    async () => (await device()).rows.length === 1,
    'Clearing removes only this topic'
  );
  await page.goto('about:blank');

  // Chromium's context offline emulation leaves the service worker's own
  // loopback transport online. Disconnect that fetch too, not its response.
  const disconnectWorker = route =>
    route.request().serviceWorker()
      ? route.abort('internetdisconnected')
      : route.continue();
  await context.route(`${origin}/`, disconnectWorker);
  const note = 'Unassigned train note';
  const cold = await context.newPage();
  await cold.goto(aUrl);
  const editor = tab => tab.getByRole('textbox', {name: 'New offline note'});
  assert.equal(await editor(cold).inputValue(), '');
  const firstNote = 'Note moved after the tab conflict';
  await editor(cold).fill(firstNote);
  await cold.getByText(/Saved on this device/).waitFor();
  await cold.close();
  const another = await context.newPage();
  await another.goto(cUrl);
  await editor(another).fill(note);
  await another.getByText(/Saved on this device/).waitFor();
  await another.close();
  await page.goto(cUrl);
  assert.equal(await editor(page).inputValue(), '');
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /train note|Updated from|continuity|destination/
  );
  assert.deepEqual(await page.evaluate(() => caches.keys()), []);
  await screenshot('offline-editor');
  await context.unroute(`${origin}/`, disconnectWorker);
  await context.setOffline(false);
  await status(notePeer, 'Ready');
  await button(notePeer, 'Review offline note here').click();
  await button(notePeer, 'Use draft in this context').waitFor();
  assert.equal(await draft(notePeer).inputValue(), firstNote);
  await draft(notePeer).fill('');
  await eventually(
    async () => !(await device()).rows.some(row => row[2] === firstNote),
    'Clearing the imported note removed its device revision'
  );
  await notePeer.reload();
  await status(notePeer, 'Ready');
  assert.equal(await draft(notePeer).inputValue(), '');
  await notePeer.close();
  await button(page, 'Reconnect').click();
  await status(page, 'Ready');
  assert.equal(await message.inputValue(), '');
  await open(a);
  assert.equal(await message.inputValue(), newer);
  const transfer = button(page, 'Review offline note here');
  assert.ok(!(await transfer.isVisible()));
  await open(c);
  await transfer.click();
  await button(page, 'Use draft in this context').waitFor();
  assert.equal(await message.inputValue(), note);
  assert.equal((await device()).notes.length, 0);
  await reload();
  assert.equal(await message.inputValue(), note);
  assert.ok(await send.isDisabled());
  await message.press('Enter');
  assert.equal(submissions.length, 2);
  await button(page, 'Use draft in this context').click();
  await send.click();
  await eventually(() => submissions.length === 3, 'One deliberate submission');
  assert.ok(!(await device()).rows.some(row => row[2] === note));
  // Repeating an instruction deliberately is not a replay of the first Send.
  await message.fill(note);
  await eventually(
    async () => (await device()).rows.some(row => row[2] === note),
    'A separate revision can have identical text'
  );
  await reload();
  assert.equal(await message.inputValue(), note);
  assert.ok(await send.isDisabled());
  const nextDraft = 'Next draft while delivery is uncertain';
  await message.fill(nextDraft);
  await eventually(
    async () => (await device()).rows.some(row => row[2] === nextDraft),
    'A distinct newer draft persists'
  );
  await reload();
  assert.equal(await message.inputValue(), nextDraft);
  assert.ok(await send.isDisabled());

  const writer = await context.newPage();
  await writer.goto(cUrl);
  await status(writer, 'Ready');
  heldList = Promise.withResolvers();
  await page.reload();
  const releaseListing = await heldList.promise;
  await createTopic(writer, 'New peer topic');
  await draft(writer).fill('Created after the listing');
  const peerDraft = async () =>
    (await device()).rows.some(row => row[2] === 'Created after the listing');
  await eventually(peerDraft, 'Peer wrote a new topic draft');
  releaseListing();
  heldList = undefined;
  await status(page, 'Ready');
  await writer.evaluate(
    key => navigator.locks.request(key, () => {}),
    deviceKey
  );
  assert.ok(await peerDraft(), 'A prior listing cannot delete newer drafts');

  await createTopic(page, 'Failed upload');
  const upload = Promise.withResolvers();
  const reject = Promise.withResolvers();
  await page.route(
    '**/media/file-uploads/*',
    async route => {
      upload.resolve();
      await reject.promise;
      await route.abort();
    },
    {times: 1}
  );
  const file = page.waitForEvent('filechooser');
  await button(page, 'Attach files').click();
  await (
    await file
  ).setFiles({
    name: 'proposal.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Synthetic text')
  });
  await message.fill('First proposal');
  await send.click();
  await upload.promise;
  await message.fill('Second proposal');
  await eventually(
    async () => (await device()).rows.some(row => row[2] === 'Second proposal'),
    'Newer draft committed before the first upload failed'
  );
  reject.resolve();
  const recover = button(page, 'Recover unsent draft');
  await recover.waitFor();
  await reload();
  assert.equal(await message.inputValue(), 'Second proposal');
  assert.ok(await recover.isDisabled());
  await message.fill('');
  await recover.click();
  assert.equal(await message.inputValue(), 'First proposal');
  assert.ok(await send.isDisabled(), 'Missing file must be reviewed');
  await screenshot('recovered-after-failed-upload');

  holdSubmit = false;
  await createTopic(page, 'Disconnect before steer');
  await message.fill('Steering late turn');
  await send.click();
  await status(page, 'Receiving reply');
  const unsent = 'Keep this unsubmitted guidance';
  await message.fill(unsent);
  const savedSteer = async () =>
    (await device()).rows.some(row => row[2] === unsent);
  await eventually(savedSteer, 'Guidance saved before clicking Steer');
  await withWriter(writer, async () => {
    await button(page, 'Steer').click();
    assert.ok(await message.evaluate(el => el.readOnly));
    await context.setOffline(true);
    await status(page, 'Offline. Reconnecting when back online…');
  });
  await eventually(
    () => message.evaluate(el => !el.readOnly),
    'The disconnected Steer was cancelled'
  );
  await eventually(savedSteer, 'Unsubmitted guidance remains recoverable');
  await context.setOffline(false);
  await context.request.post(`${process.env.CHANNELS_TEST_MODEL}/release`);
  await reload();
  assert.equal(await message.inputValue(), unsent);
  assert.equal(steers, 0);

  const checkRevocation = async () => {
    await eventually(
      () =>
        writer.evaluate(
          async key =>
            (await navigator.locks.query()).pending.some(
              lock => lock.name === key
            ),
          deviceKey
        ),
      'Revocation waits for the existing writer'
    );
    assert.ok(await device(writer), 'Still locked by the prior writer');
  };
  if (phone) await page.locator('#topics-back').click();
  await button(page, 'App settings').click();
  await withWriter(writer, async () => {
    page.once('dialog', dialog => dialog.accept());
    await toggle.click();
    await checkRevocation();
  });
  await eventually(
    async () => (await toggle.getAttribute('aria-checked')) === 'false',
    'Opted out'
  );
  await page.locator('#app-back').click();
  assert.equal(await device(), null);
  await toggleRecovery(true);
  await createTopic(page, 'Device cleanup');
  await message.fill('Deleted topic draft');
  await eventually(
    async () =>
      (await device()).rows.some(row => row[2] === 'Deleted topic draft'),
    'Draft before deletion'
  );
  await openSettings();
  await button(page, 'Delete topic').click();
  await button(page, 'Confirm').click();
  await page.waitForURL('**/#/topics');
  await eventually(
    async () =>
      !(await device()).rows.some(row => row[2] === 'Deleted topic draft'),
    'Deletion drops device copy'
  );
  await createTopic(page, 'Device scope');
  changedProfile = true;
  await reload();
  assert.equal(await device(), null, 'Profile change revokes device recovery');
  changedProfile = false;
  await reload();
  await page.evaluate(key => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key)
        throw new DOMException('Fixture quota', 'QuotaExceededError');
      return setItem.call(this, name, value);
    };
  }, deviceKey);
  if (phone) await page.locator('#topics-back').click();
  await button(page, 'App settings').click();
  await toggle.click();
  await page.getByText(/Could not save on this device/).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  await page.locator('#app-back').click();
  await page.reload();
  await page.goto(aUrl);
  await status(page, 'Ready');
  await toggleRecovery(true);
  await open(a);
  await message.fill('Private until sign-out');
  await eventually(
    async () => (await device()).rows.length > 0,
    'Device record before sign-out'
  );
  await writer.goto(aUrl);
  await writer.reload();
  await status(writer, 'Ready');
  assert.equal(await draft(writer).inputValue(), 'Private until sign-out');
  await writer.clock.install();
  let peerAuthChecks = 0;
  writer.on('request', request => {
    if (request.url().endsWith('/api/auth/me')) peerAuthChecks++;
  });
  let logoutPending = false;
  const allowLogout = Promise.withResolvers();
  await context.route('**/auth/logout', async route => {
    logoutPending = true;
    await allowLogout.promise;
    await route.continue();
  });
  if (phone) await page.locator('#topics-back').click();
  await button(page, 'App settings').click();
  await withWriter(writer, async () => {
    await button(page, 'Sign out').click();
    await checkRevocation();
    await writer
      .locator('#topic-rows button')
      .first()
      .waitFor({state: 'detached'});
    await writer.clock.runFor(5000);
    assert.equal(peerAuthChecks, 0, 'No reconnect while erasure is pending');
    assert.equal(await writer.locator('#draft').inputValue(), '');
    assert.equal(
      await writer.evaluate(k => sessionStorage.getItem(k), key),
      null
    );
  });
  try {
    await eventually(() => logoutPending, 'Held the logout POST');
    await writer.bringToFront();
    await writer.waitForURL(`${origin}/login**`, {timeout: 5000});
    assert.equal(peerAuthChecks, 0, 'No reauthentication with the old cookie');
    assert.equal(
      (await context.request.get(`${origin}/api/auth/me`)).status(),
      200
    );
  } finally {
    allowLogout.resolve();
  }
  await page.waitForURL(`${origin}/login**`);
  assert.equal(
    (await context.request.get(`${origin}/api/auth/me`)).status(),
    401
  );
  assert.equal(
    await writer.evaluate(k => sessionStorage.getItem(k), key),
    null
  );
  await writer.close();
  assert.equal(await stored(), null);
  assert.equal(await device(), null);
  assert.equal(submissions.length, 4);
  return {
    original,
    storedDrafts: 2,
    pendingReplays: 0,
    submissions: submissions.length
  };
});
