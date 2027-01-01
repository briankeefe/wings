import assert from 'node:assert/strict';
import {
  attachmentPicker,
  button,
  createTopic,
  draft,
  eventually,
  run,
  status
} from './browser.mjs';

await run('queued-follow-ups', async ({context, page, screenshot}) => {
  page.on('pageerror', error => console.error('Wings page error:', error));
  await page.emulateMedia({reducedMotion: 'reduce'});
  const phone = process.argv[2] === 'phone';
  const {CHANNELS_QUEUE_MATCHED, CHANNELS_TEST_MODEL: model} = process.env;
  const submissions = [],
    interrupts = [],
    steers = [];
  const receipts = new Map(),
    starts = new Map(),
    completions = new Map();
  let fault, forwardFirst, loseAcknowledgement, refusal, stopped;
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const requests = new Map();
    let unseenSubmission, interruptRequest;
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (frame.method === 'session.steer') steers.push(frame.params);
      if (frame.method === 'session.interrupt') {
        interrupts.push(frame.params);
        interruptRequest = frame.id;
      }
      if (frame.method !== 'prompt.submit') return stock.send(raw);
      submissions.push(frame.params);
      const mode = fault;
      fault = undefined;
      requests.set(frame.id, {input: frame.params.submission_id, mode});
      if (mode === 'drop') unseenSubmission = frame.params.submission_id;
      if (mode === 'hold') {
        forwardFirst = () => stock.send(raw);
      } else if (mode === 'refuse') {
        frame.params.expected_target = 'no-longer-current';
        stock.send(JSON.stringify(frame));
      } else stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (interruptRequest && frame.id === interruptRequest)
        stopped = frame.result;
      const event = frame.method === 'event' && frame.params;
      if (event?.type === 'message.start')
        starts.set(event.admission_id, event);
      if (event?.type === 'message.complete')
        completions.set(event.admission_id, event);
      // Force discovery on the new socket, not from the broadcast before RPC ack.
      if (
        unseenSubmission &&
        event?.type === 'session.info' &&
        event.payload.pending?.some(item => item.input_id === unseenSubmission)
      )
        return;
      const request = requests.get(frame.id);
      if (request) {
        requests.delete(frame.id);
        if (request.mode === 'refuse') refusal = frame.error?.data?.reason;
        else if (frame.result) receipts.set(request.input, frame.result);
        if (request.mode === 'drop') {
          loseAcknowledgement = () => browser.close();
          return;
        }
      }
      browser.send(raw);
    });
  });

  const release = async path => {
    assert.equal(
      (await fetch(`${model}/${path}`, {method: 'POST'})).status,
      204
    );
  };
  const message = draft(page);
  const send = button(page, 'Send');
  const queue = button(page, 'Queue');
  const steer = button(page, 'Steer');
  async function onlyGlyph(action, glyph) {
    const visible = action.locator('svg path:visible');
    assert.equal(await visible.count(), 1, `Only ${glyph} should be visible`);
    assert.equal(await visible.and(action.locator(glyph)).isVisible(), true);
  }
  const queueMenu = page.getByRole('group', {name: 'Send options'});
  const queueMessage = button(queueMenu, 'Queue message');
  const touch = phone ? await context.newCDPSession(page) : undefined;
  const delay = () => new Promise(resolve => setTimeout(resolve, 550));
  async function pressSteer() {
    const box = await steer.boundingBox();
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const point = {x, y};
    if (touch) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [point]
      });
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
    }
    return async mode => {
      if (mode === 'move') {
        if (touch)
          await touch.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{x: x - 48, y}]
          });
        else {
          await page.mouse.move(x - 48, y);
          await page.mouse.move(x, y);
        }
      }
      if (touch)
        await touch.send('Input.dispatchTouchEvent', {
          type: mode === 'cancel' ? 'touchCancel' : 'touchEnd',
          touchPoints: []
        });
      else await page.mouse.up();
    };
  }
  async function holdSteer(mode) {
    const finish = await pressSteer();
    await delay();
    await finish(mode);
  }
  async function menuIsFocused() {
    await queueMessage.waitFor();
    assert.equal(await steer.getAttribute('aria-expanded'), 'true');
    assert.equal(
      await queueMessage.evaluate(el => el === document.activeElement),
      true
    );
    const [popup, composer] = await Promise.all([
      queueMenu.boundingBox(),
      page.locator('#typed-entry').boundingBox()
    ]);
    assert.ok(
      popup.y + popup.height <= composer.y - 3,
      'Queue options stay above the draft boundary'
    );
  }
  const user = page.getByRole('article', {name: 'User', exact: true});
  const assistant = page.getByRole('article', {name: 'Assistant', exact: true});
  const queueStatus = page.locator('#queue-status');
  const live = assistant.getByText('The first survey team checked in. 🧭', {
    exact: true
  });
  const liveTool = page.locator('.tool-live');
  const first = 'Queue the first follow-up';
  const second = 'Queue the second follow-up';
  const holding = 'Steering tool turn: field notes';
  const newer = 'Keep reviewing\nDo not send this draft';
  const count = n =>
    eventually(
      async () =>
        (await queueStatus.textContent()) === (n ? `${n} queued` : ''),
      `Expected ${n} queued messages`
    );

  await createTopic(page, 'Other notes');
  await createTopic(page, 'Survey follow-ups');
  const topic = page.url();
  await message.fill('Earlier example');
  await onlyGlyph(send, '.send-arrow');
  await send.click();
  const original = assistant.filter({hasText: 'Verified list item'}).first();
  await original.waitFor();
  await status(page, 'Ready');
  await message.fill(holding);
  await send.click();
  await status(page, 'Receiving reply');
  await release('release-tool');
  await liveTool.waitFor();
  await release('chunk/0');
  await live.waitFor();
  await message.fill(first);
  if (CHANNELS_QUEUE_MATCHED === '1') {
    await page.reload();
    await live.waitFor();
    await liveTool.waitFor();
    assert.equal(await button(page, 'Steer').isEnabled(), true);
    await screenshot('before');
    assert.equal((await fetch(`${model}/wings-release/candidate`)).status, 204);
    await eventually(async () => {
      try {
        return (await page.request.get(topic)).ok();
      } catch {
        return false;
      }
    }, 'Candidate proxy listening after restart');
    await page.reload();
    await live.waitFor();
    await liveTool.waitFor();
    await eventually(
      async () => (await message.inputValue()) === first,
      'Draft restored across the unchanged-to-candidate reload'
    );
  }
  assert.equal(await steer.isEnabled(), true);
  assert.equal(await queue.isVisible(), false);
  await onlyGlyph(steer, '.steer-arrow');
  await steer.click({button: 'right'});
  await menuIsFocused();
  await screenshot('after-menu');
  await page.keyboard.press('Escape');
  await queueMenu.waitFor({state: 'hidden'});
  await steer.focus();
  await page.keyboard.press('Shift+F10');
  await menuIsFocused();
  await page.keyboard.press('Escape');
  await queueMenu.waitFor({state: 'hidden'});
  assert.equal(await steer.evaluate(el => el === document.activeElement), true);
  await holdSteer('move');
  if (phone) await holdSteer('cancel');
  assert.equal(await queueMenu.isVisible(), false);
  assert.equal(await message.inputValue(), first);
  const stalePress = await pressSteer();
  await message.fill('Refused queue attempt');
  await delay();
  await stalePress();
  assert.equal(
    await queueMenu.isVisible(),
    false,
    'Editing invalidates the held action'
  );
  assert.equal(submissions.length, 2);
  assert.deepEqual(steers, []);
  fault = 'refuse';
  await message.press('Control+Enter');
  await eventually(
    async () =>
      refusal === 'stale_topic' &&
      (await message.inputValue()) === 'Refused queue attempt',
    'Stock binding refusal restores the exact unsent draft'
  );
  await count(0);

  await message.fill(first);
  fault = 'hold';
  if (phone) {
    await holdSteer();
    await menuIsFocused();
    assert.equal(await message.inputValue(), first);
    assert.equal(submissions.length, 3, 'Releasing a hold only opens the menu');
    await screenshot('touch-queue-menu');
    await queueMessage.tap();
  } else {
    await holdSteer();
    await menuIsFocused();
    await page.keyboard.press('Escape');
    await queueMenu.waitFor({state: 'hidden'});
    assert.equal(submissions.length, 3);
    await message.press('Control+Enter');
  }
  assert.equal(await message.inputValue(), '');
  await queueStatus.getByText('Queueing…', {exact: true}).waitFor();
  assert.equal(await live.isVisible(), true);
  assert.equal(await liveTool.isVisible(), true);
  await screenshot('after-pending');
  await eventually(() => forwardFirst, 'First Queue RPC reached the relay');
  await original
    .getByText('Verified list item', {exact: true})
    .click({button: 'right'});
  await button(page, 'Reply').click();
  await message.fill(second);
  const files = await attachmentPicker(page);
  await files.setFiles({
    name: 'survey-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Fixture field note')
  });
  forwardFirst();
  await count(1);
  assert.equal(await message.inputValue(), second);
  assert.equal(await steer.count(), 0);
  assert.equal(
    await queue.isEnabled(),
    true,
    'Quote and file offer Queue directly'
  );
  await onlyGlyph(queue, '.queue-icon');
  fault = 'drop';
  if (phone) await queue.tap();
  else await message.press('Meta+Enter');
  assert.equal(await message.inputValue(), '');
  assert.equal(await button(page, 'Remove reply quote').isVisible(), false);
  assert.equal(await button(page, 'Remove survey-note.txt').isVisible(), false);
  await message.fill(newer);
  await eventually(
    () => loseAcknowledgement,
    'Second Queue persisted with an unread acknowledgement'
  );
  const [seed, held, refused, plain, attached] = submissions;
  const heldReceipt = receipts.get(held.submission_id);
  const firstReceipt = receipts.get(plain.submission_id);
  const secondReceipt = receipts.get(attached.submission_id);
  assert.deepEqual(
    submissions.map(params => params.require_idle),
    [true, true, false, false, false]
  );
  assert.equal(
    new Set(submissions.map(params => params.submission_id)).size,
    5
  );
  assert.equal(refused.text, 'Refused queue attempt');
  assert.equal(plain.expected_target, held.session_id);
  assert.equal(attached.expected_target, held.session_id);
  assert.equal(plain.text, first);
  assert.match(
    attached.text,
    /^Replying to an earlier assistant message:\n> .+\n\nQueue the second follow-up/s
  );
  assert.equal(attached.files.length, 1);
  assert.equal(firstReceipt.status, 'queued');
  assert.equal(secondReceipt.status, 'queued');
  assert.ok(firstReceipt.sequence < secondReceipt.sequence);
  assert.equal(starts.has(firstReceipt.admission_id), false);
  assert.equal(starts.has(secondReceipt.admission_id), false);
  assert.deepEqual(steers, []);
  assert.deepEqual(interrupts, []);
  await queueStatus.getByText('1 queued · Queueing…', {exact: true}).waitFor();
  loseAcknowledgement();
  await count(2);
  assert.equal(
    await live.isVisible(),
    true,
    'Queue admission does not erase first-turn prose'
  );
  assert.equal(
    await liveTool.isVisible(),
    true,
    'The first-turn tool row remains live'
  );
  assert.equal(
    await liveTool.evaluate(
      (tool, prose) =>
        Boolean(
          tool.compareDocumentPosition(
            [...document.querySelectorAll('.reply-copy')].find(el =>
              el.textContent.includes(prose)
            )
          ) & Node.DOCUMENT_POSITION_FOLLOWING
        ),
      'The first survey team checked in.'
    ),
    true,
    'First-turn tools still precede its streaming reply'
  );
  assert.equal(await user.filter({hasText: second}).count(), 0);
  assert.equal(await message.inputValue(), newer);
  await screenshot('after-queued');

  await steer.focus();
  await page.keyboard.press('Shift+F10');
  await menuIsFocused();
  if (phone) await button(page, 'Back to Topics').click();
  await page.getByRole('button', {name: /^Other notes\b/}).click();
  await queueMenu.waitFor({state: 'hidden'});
  await status(page, 'Ready');
  await count(0);
  await message.fill('Draft in another topic');
  if (phone) await button(page, 'Back to Topics').click();
  await page.getByRole('button', {name: /^Survey follow-ups\b/}).click();
  await count(2);
  await page.reload();
  await count(2);
  assert.equal(page.url(), topic);
  assert.equal(await message.inputValue(), newer);
  assert.equal(
    await page.locator('#notice').textContent(),
    '',
    'Accepted quotes and files are not reported as lost draft parts on reload'
  );
  assert.equal(
    submissions.length,
    5,
    'Neither reconnect, switch nor reload replays a send'
  );

  for (const i of [1, 2, 3]) await release(`chunk/${i}`);
  await count(1);
  await eventually(
    () => starts.has(firstReceipt.admission_id),
    'Stock started the first confirmed admission'
  );
  // A running admission can still be a local echo until stock saves its turn.
  const firstMessage = user.filter({hasText: first});
  const echo = page
    .getByRole('article', {name: 'Unconfirmed user message', exact: true})
    .and(page.locator(`[data-id="pending:${plain.submission_id}"]`))
    .filter({hasText: first});
  await firstMessage.or(echo).waitFor({timeout: 20_000});
  await page.locator('#reply-comet').waitFor();
  assert.equal(starts.has(secondReceipt.admission_id), false);
  assert.equal(await user.filter({hasText: second}).count(), 0);
  assert.equal(await message.inputValue(), newer);
  await screenshot('after-first-started');
  const finishAfterTurn = await pressSteer();
  await release('release-reply');
  await assistant
    .getByText('The second queued reply finished.', {exact: true})
    .waitFor();
  await status(page, 'Ready');
  await count(0);
  await delay();
  await finishAfterTurn();
  assert.equal(await queueMenu.isVisible(), false);
  assert.equal(
    await message.inputValue(),
    newer,
    'A hold spanning completion never sends'
  );
  const ids = [heldReceipt, firstReceipt, secondReceipt].map(
    receipt => receipt.admission_id
  );
  assert.deepEqual(
    [...starts.keys()].filter(id => ids.includes(id)),
    ids
  );
  assert.deepEqual(
    [...completions.keys()].filter(id => ids.includes(id)),
    ids
  );
  const turns = ids.map(id => ({
    id,
    generation: starts.get(id).execution_generation,
    user: completions.get(id).payload.persisted_turn.user_row_id,
    reply: completions.get(id).payload.persisted_turn.final_assistant_row_id
  }));
  assert.equal(new Set(turns.map(turn => turn.generation)).size, 3);
  assert.ok(
    turns[0].user < turns[0].reply &&
      turns[0].reply < turns[1].user &&
      turns[1].user < turns[1].reply &&
      turns[1].reply < turns[2].user &&
      turns[2].user < turns[2].reply
  );
  assert.equal(await firstMessage.count(), 1);
  assert.equal(await firstMessage.getAttribute('data-id'), String(turns[1].user));
  assert.equal(await echo.count(), 0);
  const attachedMessage = user.filter({hasText: second});
  assert.equal(await attachedMessage.count(), 1);
  assert.equal(
    await attachedMessage.getAttribute('data-id'),
    String(turns[2].user)
  );
  assert.equal(
    await attachedMessage
      .getByText('Attached: survey-note.txt', {exact: true})
      .count(),
    1
  );
  assert.equal(submissions.length, 5);
  assert.equal(receipts.has(seed.submission_id), true);
  assert.deepEqual(steers, []);
  assert.deepEqual(interrupts, []);

  await message.fill('Timeline first turn for Stop');
  await send.click();
  await status(page, 'Receiving reply');
  await message.fill('Queue after Stop');
  await message.press('Control+Enter');
  await count(1);
  const running = await eventually(
    () => receipts.get(submissions[5]?.submission_id),
    'Stock admitted the Stop test reply'
  );
  const waiting = await eventually(
    () => receipts.get(submissions[6]?.submission_id),
    'Stock admitted the waiting follow-up'
  );
  assert.equal(waiting.status, 'queued');
  await button(page, 'Topic actions').click();
  await button(page, 'Stop').click();
  await eventually(() => stopped, 'Stock acknowledged the explicit Stop');
  assert.equal(interrupts.length, 1);
  assert.equal(
    interrupts[0].execution_generation,
    starts.get(running.admission_id).execution_generation
  );
  assert.equal(starts.has(waiting.admission_id), false);
  await release('release');
  await user.getByText('Queue after Stop', {exact: true}).waitFor();
  await status(page, 'Ready');
  await count(0);
  assert.equal(
    completions.get(running.admission_id)?.payload.status,
    'interrupted'
  );
  assert.ok(completions.get(waiting.admission_id)?.payload.persisted_turn);
  assert.deepEqual(steers, []);
  if (phone) await button(page, 'Back to Topics').click();
  await page.getByRole('button', {name: /^Other notes\b/}).click();
  await status(page, 'Ready');
  assert.equal(await message.inputValue(), 'Draft in another topic');
  return {
    proof:
      'Stock Queue admitted two inputs in FIFO without steering or interrupting the held stream; lost ack, switch, and reload did not replay or erase drafts.',
    refusal,
    turns,
    queuedSequence: [firstReceipt.sequence, secondReceipt.sequence],
    stop: {
      generation: interrupts[0].execution_generation,
      nextAdmission: waiting.admission_id
    },
    submitted: submissions.length
  };
});
