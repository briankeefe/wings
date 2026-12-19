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
  let holdSubmit = false,
    changedProfile = false;
  const phone = process.argv[2] === 'phone';
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    let describe;
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'runtime.describe') describe = frame.id;
      if (frame.method === 'prompt.submit') {
        submissions.push(frame.params);
        if (holdSubmit) return;
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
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
  await message.press('Enter');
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
  await peer.close();
  if (phone) await page.locator('#topics-back').click();
  await button(page, 'App settings').click();
  await button(page, 'Sign out').click();
  await page.waitForURL(`${origin}/login**`);
  assert.equal(await stored(), null);
  assert.equal(submissions.length, 2);
  return {
    original,
    storedDrafts: 2,
    pendingReplays: 0,
    submissions: submissions.length
  };
});
