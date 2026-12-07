import assert from 'node:assert/strict';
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
  await createTopic(page, 'Field guides');
  await draft(page).fill('Show earlier observations');
  await button(page, 'Send').click();
  await page.getByText('Earlier observations.', {exact: true}).waitFor();
  await status(page, 'Ready');
  await draft(page).fill('Show the links');
  await button(page, 'Send').click();
  const bookmark = page.url();
  const last = page
    .getByRole('article', {name: 'Assistant', exact: true})
    .last();
  const link = last.getByRole('link', {name: north});
  await link.waitFor();
  await status(page, 'Ready');
  // Reopen the settled conversation without the send anchor.
  await page.reload();
  assert.equal(page.url(), bookmark);
  await link.waitFor();
  const composer = page.locator('.composer');
  const feed = page.getByRole('region', {name: 'Message history'});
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
    await last.hover();
    assert.equal(await opacity(), '1');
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
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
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
  return {
    exactMarkdownCopied: true,
    activatedURL: northURL,
    focusReturnedToDraft: true
  };
});
