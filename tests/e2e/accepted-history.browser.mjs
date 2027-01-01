import assert from 'node:assert/strict';
import {
  attachmentPicker,
  button,
  checkBlockedReturn,
  createTopic,
  draft,
  eventually,
  origin,
  run,
  status,
  trackMessageArrivals
} from './browser.mjs';

// A separate authenticated socket never sees the browser-side fault injection.
async function verifyStock(page, attempt) {
  return page.evaluate(async ({params, admission}) => {
    const response = await fetch('/api/auth/ws-ticket', {method: 'POST'});
    if (!response.ok) throw new Error(`Independent ticket: ${response.status}`);
    const {ticket} = await response.json();
    const socket = new WebSocket(
      `ws://${location.host}/api/ws?native_dial=browser`,
      ['hermes-gateway-v1', `hermes-gateway-ticket.${ticket}`]
    );
    let id = 0;
    const rpc = (method, params) =>
      new Promise((resolve, reject) => {
        const requestId = String(++id);
        const timer = setTimeout(() => {
          socket.removeEventListener('message', receive);
          reject(new Error(`Independent RPC timed out: ${method}`));
        }, 5000);
        function receive({data}) {
          const frame = JSON.parse(data);
          if (frame.id !== requestId) return;
          clearTimeout(timer);
          socket.removeEventListener('message', receive);
          if (frame.error)
            reject(new Error(`${method}: ${frame.error.message}`));
          else resolve(frame.result);
        }
        socket.addEventListener('message', receive);
        socket.send(
          JSON.stringify({jsonrpc: '2.0', id: requestId, method, params})
        );
      });
    try {
      await Promise.race([
        new Promise((resolve, reject) => {
          socket.onopen = resolve;
          socket.onerror = () =>
            reject(new Error('Independent socket failed to connect'));
        }),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('Independent socket did not open')),
            5000
          )
        )
      ]);
      await rpc('topic.list', {});
      await rpc('topic.history', {session_id: params.topic_id});
      const deadline = Date.now() + 10_000;
      do {
        const receipt = await rpc('prompt.receipt', {
          session_id: params.session_id,
          admission_id: admission,
          include_result: true
        });
        if (receipt.status === 'terminal') {
          const transcript = await rpc('session.transcript', {
            session_id: params.session_id,
            order: 'latest',
            limit: 100
          });
          return {receipt, rows: transcript.rows};
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      throw new Error('Stock never reached a terminal receipt');
    } finally {
      socket.close();
    }
  }, attempt);
}

await run('accepted-history', async ({context, page, screenshot}) => {
  const arrivals = await trackMessageArrivals(page);
  const attempts = [];
  let fault;
  let refuse, releaseAck, readGate;
  let holdInitialize, releaseSubmit;
  const holdRead = (method, sessionId) => (readGate = {method, sessionId});
  await page.routeWebSocket('**/api/ws?*', browser => {
    const stock = browser.connectToServer();
    const pending = new Map();
    browser.onMessage(raw => {
      const frame = JSON.parse(raw);
      if (holdInitialize && frame.method === 'topic.initialize') {
        holdInitialize(() => stock.send(raw));
        holdInitialize = undefined;
        return;
      }
      if (
        readGate &&
        readGate.method === frame.method &&
        frame.params?.session_id === readGate.sessionId
      ) {
        pending.set(frame.id, {readGate});
        readGate = undefined;
      }
      if (frame.method === 'prompt.submit') {
        if (refuse) {
          const respond = refuse;
          refuse = null;
          respond(() =>
            browser.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: frame.id,
                error: {
                  code: -32000,
                  message: 'Fixture refusal',
                  data: {reason: 'topic_model_unavailable'}
                }
              })
            )
          );
          return;
        }
        const attempt = {params: frame.params, fault};
        attempts.push(attempt);
        if (fault?.dropBeforeStock) {
          void browser.close({
            code: 1011,
            reason: 'fixture dropped the request'
          });
          return;
        }
        pending.set(frame.id, attempt);
        if (fault?.holdSubmit) {
          releaseSubmit = () => stock.send(raw);
          return;
        }
      }
      stock.send(raw);
    });
    stock.onMessage(raw => {
      const frame = JSON.parse(raw);
      const attempt = pending.get(frame.id);
      if (attempt) {
        pending.delete(frame.id);
        if (attempt.readGate) {
          assert.ok(frame.result, 'The fixture holds a real successful read');
          attempt.readGate.release = (fail = false) =>
            browser.send(
              fail
                ? JSON.stringify({
                    jsonrpc: '2.0',
                    id: frame.id,
                    error: {
                      code: -32000,
                      message: 'Fixture history unavailable'
                    }
                  })
                : raw
            );
          return;
        }
        attempt.admission = frame.result?.admission_id;
        if (attempt.fault.dropAck) {
          void browser.close({
            code: 1011,
            reason: 'fixture dropped admission acknowledgment'
          });
          return;
        }
        if (attempt.fault.holdAck) {
          releaseAck = () => browser.send(raw);
          return;
        }
      }
      if (fault && fault.mode !== 'pass' && frame.method) return;
      if (
        fault &&
        fault.mode !== 'pass' &&
        Array.isArray(frame.result?.events)
      ) {
        frame.result.events = [];
        browser.send(JSON.stringify(frame));
        return;
      }
      if (
        fault &&
        fault.mode !== 'pass' &&
        !fault.passReceipt &&
        frame.result?.result?.persisted_turn
      ) {
        delete frame.result.result;
        browser.send(JSON.stringify(frame));
        return;
      }
      if (fault && fault.mode !== 'pass' && Array.isArray(frame.result?.rows)) {
        const submission = attempts.find(entry => entry.fault === fault)?.params
          .submission_id;
        frame.result.rows = frame.result.rows.flatMap(row => {
          if (
            !submission ||
            row.role !== 'user' ||
            row.display_metadata?.submission_id !== submission
          )
            return [row];
          fault.filtered++;
          // Stock's forward cursor cannot certify a prefix changed by the fixture.
          // Withhold its validation so Wings pages the altered history afresh.
          delete frame.result.reset;
          // Same text and row ID must not acknowledge a different submission.
          if (fault.mode === 'decoy')
            return [
              {
                ...row,
                display_metadata: {
                  ...row.display_metadata,
                  submission_id: 'f'.repeat(32)
                }
              }
            ];
          return [];
        });
        browser.send(JSON.stringify(frame));
      } else browser.send(raw);
    });
  });
  const probe = await context.newPage();
  await probe.goto(`${origin}/channels-icon.svg`);
  const send = button(page, 'Send');
  const comet = page.locator('#reply-comet');
  const resume = button(page, 'Check delivery');
  const dismiss = button(page, 'Dismiss unconfirmed message');
  const notice = page.locator('#notice');
  const user = page.getByRole('article', {name: 'User', exact: true});
  const pending = page.getByRole('article', {
    name: 'Unconfirmed user message',
    exact: true
  });

  async function submit(title, text, {dropAck, holdAck, nextDraft} = {}) {
    fault = {
      mode: 'hide',
      dropAck,
      holdAck,
      holdSubmit: Boolean(nextDraft),
      filtered: 0
    };
    await createTopic(page, title);
    const initialization =
      nextDraft && holdRead('topic.initialize', page.url().split('/').at(-1));
    await draft(page).fill(text);
    await send.click();
    assert.equal(
      await draft(page).inputValue(),
      '',
      'Send immediately clears the field'
    );
    if (initialization) {
      await eventually(
        () => initialization.release,
        'Stock initialized while its reply is held'
      );
      assert.equal(await user.count(), 0);
      await screenshot('send-cleared-before-stock');
      await draft(page).fill(nextDraft);
      initialization.release();
      const forward = await eventually(
        () => releaseSubmit,
        'The actual prompt.submit is held before forwarding to stock'
      );
      assert.equal(await draft(page).inputValue(), nextDraft);
      forward();
      releaseSubmit = undefined;
    }
    const attempt = await eventually(
      () => attempts.find(entry => entry.fault === fault && entry.admission),
      `Stock must acknowledge ${title}`
    );
    return attempt;
  }

  async function evidence(attempt) {
    const {receipt, rows} = await verifyStock(probe, attempt);
    const turn = receipt.result?.persisted_turn;
    assert.equal(receipt.admission_id, attempt.admission);
    assert.equal(receipt.outcome, 'completed');
    assert.equal(turn?.complete, true);
    assert.equal(receipt.ref.session_id, attempt.params.session_id);
    const submitted = rows.filter(
      row =>
        row.role === 'user' &&
        row.display_metadata?.submission_id === attempt.params.submission_id
    );
    assert.deepEqual(
      submitted.map(row => [row.row_id, row.text]),
      [[turn.user_row_id, attempt.params.text]]
    );
    assert.ok(
      rows.some(
        row =>
          row.role === 'assistant' && row.row_id === turn.final_assistant_row_id
      )
    );
    return {
      submission: attempt.params.submission_id,
      admission: receipt.admission_id,
      userRow: turn.user_row_id,
      replyRow: turn.final_assistant_row_id
    };
  }

  async function reconnect() {
    await context.setOffline(true);
    await status(page, 'Offline');
    await context.setOffline(false);
    await status(page, 'Ready');
  }

  const repeatedText = 'Accepted turn with delayed history';
  const delayed = await submit('Accepted delayed history', repeatedText, {
    holdAck: true,
    nextDraft: repeatedText
  });
  const delayedBookmark = page.url();
  assert.ok(releaseAck, 'A real Hermes acknowledgement is held');
  assert.equal(await draft(page).inputValue(), repeatedText);
  assert.equal(
    await draft(page).evaluate(element => element === document.activeElement),
    true
  );
  await pending.waitFor();
  await checkBlockedReturn(page);
  assert.equal(await button(page, 'Sending message').isEnabled(), false);
  assert.equal(await comet.isVisible(), false);
  assert.equal(attempts.length, 1);
  releaseAck();
  await status(page, 'Waiting for history…');
  assert.equal(await comet.isVisible(), false);
  assert.doesNotMatch(
    await notice.textContent(),
    /isn’t in history|wasn’t confirmed/
  );
  assert.equal(await resume.isVisible(), false);
  assert.equal(await user.count(), 0);
  assert.match(
    await pending.textContent(),
    /Accepted turn with delayed history/
  );
  await resume.waitFor();
  const delayedProof = await evidence(delayed);
  await reconnect();
  assert.ok(
    fault.filtered > 0,
    'A persisted user row was hidden from the browser'
  );
  assert.equal(await user.count(), 0);
  const beforeCatchup = await arrivals();
  fault.mode = 'decoy';
  await reconnect();
  await user.getByText(delayed.params.text, {exact: true}).waitFor();
  assert.equal(
    await pending.count(),
    1,
    'Same text with a different submission ID cannot settle the bubble'
  );
  await resume.waitFor();
  assert.match(
    await notice.textContent(),
    /Hermes accepted the message, but it isn’t in history/
  );
  assert.equal(await send.isEnabled(), false);
  await screenshot('accepted-missing');
  fault.mode = 'pass';
  await reconnect();
  await resume.waitFor({state: 'hidden'});
  assert.equal(await pending.count(), 0);
  assert.equal(await user.count(), 1);
  assert.equal(
    await button(page, 'Use draft in this context').isVisible(),
    false
  );
  assert.equal(await notice.textContent(), '');
  assert.equal(await draft(page).inputValue(), repeatedText);
  assert.equal(await send.isEnabled(), true);
  assert.equal(attempts.length, 1);
  assert.deepEqual(
    await arrivals(),
    beforeCatchup,
    'Rows recovered during reconnect do not animate'
  );

  const uncertain = await submit(
    'Lost admission acknowledgment',
    'Accepted turn with lost acknowledgment',
    {dropAck: true}
  );
  await resume.waitFor();
  // An exact receipt can prove admission even though the original ACK was lost.
  assert.match(await notice.textContent(), /Check delivery before dismissing/);
  assert.equal(await draft(page).inputValue(), '');
  assert.equal(await send.isEnabled(), false);
  const uncertainProof = await evidence(uncertain);
  await screenshot('unconfirmed');
  assert.equal(await pending.count(), 1);
  await draft(page).fill('A separate newer draft');
  const uncertainBookmark = page.url();
  await page.reload();
  await pending.getByText(uncertain.params.text, {exact: true}).waitFor();
  assert.equal(await draft(page).inputValue(), 'A separate newer draft');
  const peer = await context.newPage();
  await peer.goto(uncertainBookmark);
  await status(peer, 'Ready');
  assert.equal(await draft(peer).inputValue(), '');
  assert.equal(
    await peer.getByRole('article', {name: 'Unconfirmed user message'}).count(),
    0
  );
  await peer.close();
  // History catches up without a notification; the explicit check must
  // settle the exact row, not return an already delivered message as a draft.
  await resume.waitFor();
  fault.passReceipt = true;
  const bubble = await pending.elementHandle();
  await bubble.evaluate(element => {
    let gap = false;
    const observer = new MutationObserver(() => {
      if (!element.isConnected) gap = true;
    });
    observer.observe(element.parentElement, {childList: true});
    window.deliveryGap = () => {
      observer.disconnect();
      return gap;
    };
  });
  await resume.click();
  const delivered = user.getByText(uncertain.params.text, {exact: true});
  await delivered.waitFor();
  assert.equal(await delivered.count(), 1);
  assert.equal(await pending.count(), 0);
  assert.equal(await bubble.getAttribute('aria-label'), 'User');
  assert.equal(await page.evaluate(() => window.deliveryGap()), false);
  assert.equal(await draft(page).inputValue(), 'A separate newer draft');
  fault.mode = 'pass';
  await reconnect();
  assert.equal(
    await user.getByText(uncertain.params.text, {exact: true}).count(),
    1
  );
  assert.equal(attempts.length, 2, 'Reload and Check delivery never submit');

  await createTopic(page, 'Disconnected before stock accepts');
  fault = {mode: 'pass', dropBeforeStock: true};
  await draft(page).fill('An uncertain file submission');
  const chooser = await attachmentPicker(page);
  await chooser.setFiles({
    name: 'synthetic-outbox.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Disposable attachment bytes')
  });
  await page
    .getByRole('button', {name: 'Remove synthetic-outbox.txt'})
    .waitFor();
  await send.click();
  await resume.waitFor();
  assert.match(await notice.textContent(), /Delivery wasn’t confirmed/);
  assert.equal(attempts.length, 3);
  await page.reload();
  await pending.waitFor();
  await resume.waitFor();
  assert.match(await notice.textContent(), /Attached files were not restored/);
  await resume.click();
  await dismiss.waitFor();
  assert.equal(await draft(page).inputValue(), '');
  assert.equal(
    attempts.length,
    3,
    'No replay, even when stock never got the request'
  );
  await dismiss.click();
  await pending.waitFor({state: 'detached'});
  assert.equal(await draft(page).inputValue(), '');

  fault = {mode: 'pass'};
  await createTopic(page, 'Definite non-submission');
  const rejected = new Promise(resolve => {
    refuse = resolve;
  });
  await draft(page).fill('Keep this unsent draft');
  await send.click();
  await pending.waitFor();
  const sending = button(page, 'Sending message');
  const spinner = sending.locator('.send-spinner');
  await spinner.waitFor();
  assert.equal(
    await sending.locator('svg path:visible').count(),
    1,
    'Only the spinner is visible during Send intake'
  );
  assert.equal(await sending.isEnabled(), false);
  assert.equal(await comet.isVisible(), false);
  assert.equal(await sending.locator('.send-arrow').isVisible(), false);
  assert.equal(await spinner.evaluate(icon => icon.getAnimations().length), 1);
  await screenshot('sending-spinner');
  await page.emulateMedia({reducedMotion: 'reduce'});
  await eventually(
    () => spinner.evaluate(icon => icon.getAnimations().length === 0),
    'Reduced motion keeps the spinner still'
  );
  assert.equal(await spinner.isVisible(), true);
  (await rejected)();
  await pending.waitFor({state: 'detached'});
  await send.locator('.send-arrow').waitFor();
  assert.equal(await send.locator('.send-spinner').isVisible(), false);
  assert.equal(await draft(page).inputValue(), 'Keep this unsent draft');
  assert.match(await notice.textContent(), /Not sent/);
  assert.equal(await user.count(), 0);

  // A real topic action refreshes the foreground history without reopening it.
  await page.goto(delayedBookmark);
  await user.getByText(delayed.params.text, {exact: true}).waitFor();
  await status(page, 'Ready');
  async function pinWithHeldHistory(action) {
    await button(page, 'Topic actions').click();
    const gate = holdRead('topic.history', delayed.params.topic_id);
    await button(page, action).click();
    return eventually(() => gate.release, `Stock history held after ${action}`);
  }
  const beforeRefresh = attempts.length;
  const queuedText = 'Send after the slow history check';
  const nextDraft = 'Keep this newer draft offline';
  await draft(page).fill(queuedText);
  const releaseBinding = await pinWithHeldHistory('Pin topic');
  assert.equal(await page.evaluate(() => navigator.onLine), true);
  assert.equal(await send.count(), 1, 'An idle recheck must still offer Send');
  assert.equal(await send.isEnabled(), true);
  await send.click();
  await pending.getByText(queuedText, {exact: true}).waitFor();
  assert.equal(await draft(page).inputValue(), '');
  await draft(page).fill(nextDraft);
  await checkBlockedReturn(page);
  assert.equal(await sending.isEnabled(), false);
  assert.equal(await comet.isVisible(), false);
  assert.equal(await draft(page).inputValue(), nextDraft);
  assert.equal(
    attempts.length,
    beforeRefresh,
    'Binding has not been validated'
  );

  const transcript = holdRead('session.transcript', delayed.params.session_id);
  releaseBinding();
  const releaseTranscript = await eventually(
    () => transcript.release,
    'Stock transcript held after the binding was validated'
  );
  assert.equal(
    attempts.length,
    beforeRefresh,
    'History is still being checked'
  );
  releaseTranscript();
  const queued = user.getByText(queuedText, {exact: true});
  await queued.waitFor();
  await status(page, 'Ready');
  assert.deepEqual(
    attempts
      .slice(beforeRefresh)
      .map(({params}) => [params.topic_id, params.session_id, params.text]),
    [[delayed.params.topic_id, delayed.params.session_id, queuedText]]
  );

  await context.setOffline(true);
  await status(page, 'Offline');
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  assert.equal(await send.isEnabled(), false);
  await checkBlockedReturn(page);
  assert.equal(await draft(page).inputValue(), nextDraft);
  await context.setOffline(false);
  await status(page, 'Ready');
  assert.equal(await queued.count(), 1);
  assert.equal(await attempts.length, beforeRefresh + 1);

  const failBinding = await pinWithHeldHistory('Unpin topic');
  if (process.argv[2] === 'phone') await send.tap();
  else await draft(page).press('Enter');
  await pending.getByText(nextDraft, {exact: true}).waitFor();
  assert.equal(await draft(page).inputValue(), '');
  failBinding(true);
  await pending.waitFor({state: 'detached'});
  await eventually(
    async () => (await draft(page).inputValue()) === nextDraft,
    'A failed pre-submission read restores the draft'
  );
  await reconnect();
  assert.equal(await draft(page).inputValue(), nextDraft);
  assert.equal(await attempts.length, beforeRefresh + 1);

  // Leave the topic before stock initializes the first Send's binding.
  await createTopic(page, 'Switch during first Send');
  const firstBookmark = page.url();
  const prior = attempts.length;
  const initializing = new Promise(resolve => {
    holdInitialize = resolve;
  });
  const firstText = 'First Send while switching';
  await draft(page).fill(firstText);
  await send.click();
  const initialize = await initializing;
  await draft(page).fill(firstText);
  await page.goto(delayedBookmark);
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), nextDraft);
  initialize();
  const first = await eventually(
    () => attempts.slice(prior).find(entry => entry.admission),
    'Stock admitted the first Send while a different topic was open'
  );
  const switched = await evidence(first);
  assert.equal(await draft(page).inputValue(), nextDraft);
  await page.goto(firstBookmark);
  await user.getByText(firstText, {exact: true}).waitFor();
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), firstText);
  assert.ok(
    await send.isEnabled(),
    'A newer first-context draft is ready to send'
  );
  assert.equal(attempts.length, prior + 1);
  return {
    delayed: delayedProof,
    uncertain: uncertainProof,
    switched,
    submittedFrames: attempts.length
  };
});
