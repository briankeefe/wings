import assert from 'node:assert/strict';
import {button, createTopic, draft, run, status} from './browser.mjs';

await run('composer-keys', async ({context, page}) => {
  const phone = process.argv[2] === 'phone';
  const model = process.env.CHANNELS_TEST_MODEL;
  const sends = [];
  const steers = [];
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    browser.onMessage(raw => {
      const {method, params} = JSON.parse(raw);
      if (method === 'prompt.submit') sends.push(params.text);
      if (method === 'session.steer') steers.push(params.text);
      stock.send(raw);
    });
  });
  const message = draft(page);
  const user = page.getByRole('article', {name: 'User', exact: true});
  const input = await context.newCDPSession(page);
  const softReturn = async () => {
    // Trusted text-producing Enter with no scancode, as on Android Chromium.
    const key = {key: 'Enter', windowsVirtualKeyCode: 13};
    await input.send('Input.dispatchKeyEvent', {
      ...key,
      type: 'keyDown',
      text: '\r'
    });
    await input.send('Input.dispatchKeyEvent', {...key, type: 'keyUp'});
  };
  const evidence = [];
  for (const layout of phone ? ['phone'] : ['wide desktop', 'narrow desktop']) {
    const hold = layout !== 'wide desktop';
    if (layout === 'narrow desktop')
      await page.setViewportSize({width: 650, height: 760});
    await createTopic(page, `Composer keys: ${layout}`);
    if (hold) await button(page, 'Back to Topics').waitFor();
    assert.equal(await message.getAttribute('enterkeyhint'), 'enter');
    const text = hold ? 'Timeline first turn' : 'Wide keyboard turn';
    await message.fill(text);
    await message.press('Shift+Enter');
    await softReturn();
    await page.keyboard.type('Second paragraph');
    const expected = `${text}\n\nSecond paragraph`;
    assert.equal(await message.inputValue(), expected);
    if (!hold) {
      await message.press('Control+Enter');
      await message.press('Meta+Enter');
      assert.equal(
        await message.inputValue(),
        expected,
        'Idle queue shortcuts never send'
      );
      assert.equal(sends.length, 0);
    }

    for (const ime of [{isComposing: true}, {keyCode: 229}]) {
      const native = await message.evaluate(
        (field, options) =>
          field.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              bubbles: true,
              cancelable: true,
              ...options
            })
          ),
        ime
      );
      assert.equal(native, true, 'IME Enter must not cancel its native action');
      assert.equal(await message.inputValue(), expected);
    }
    const before = sends.length;
    await page.keyboard.down('Enter');
    if (hold) {
      await status(page, 'Receiving reply');
      await message.fill('Keyboard guidance');
      await softReturn();
      assert.equal(await message.inputValue(), 'Keyboard guidance\n');
      assert.equal(await button(page, 'Steer').isEnabled(), true);
      // The first Enter is still held and the next action is already available.
      await page.keyboard.down('Enter');
      assert.equal(await message.inputValue(), 'Keyboard guidance\n');
      assert.deepEqual(steers, []);
    }
    await page.keyboard.up('Enter');
    if (hold) {
      await message.press('NumpadEnter');
      await user.getByText('Keyboard guidance', {exact: true}).waitFor();
      assert.deepEqual(steers, ['Keyboard guidance']);
      const release = await fetch(`${model}/release`, {method: 'POST'});
      assert.equal(release.status, 204);
    }
    await page
      .getByRole('article', {name: 'Assistant', exact: true})
      .getByText('Fixture reply', {exact: true})
      .first()
      .waitFor();
    await status(page, 'Ready');
    await user.getByText(text).waitFor();
    assert.deepEqual(sends.slice(before), [expected]);
    evidence.push(
      `${layout}: Shift+Enter and code-less Return inserted lines; composing and 229 Enter stayed native; physical Enter sent once${hold ? '; repeated Enter did not steer; numpad Enter steered once' : '; idle queue shortcuts did not send'}`
    );
  }
  return evidence;
});
