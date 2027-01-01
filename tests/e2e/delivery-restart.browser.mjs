import assert from 'node:assert/strict';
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

// A separately authenticated production RPC path sees none of the UI relay's faults.
function inspect(page, requests) {
  return page.evaluate(async requests => {
    const response = await fetch('/api/auth/ws-ticket', {method: 'POST'});
    if (!response.ok) throw new Error(`Ticket: ${response.status}`);
    const {ticket} = await response.json();
    const socket = new WebSocket(
      `ws://${location.host}/api/ws?native_dial=browser`,
      ['hermes-gateway-v1', `hermes-gateway-ticket.${ticket}`]
    );
    const next = queue =>
      Promise.race([
        queue,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('RPC timed out')), 5000)
        )
      ]);
    try {
      await next(
        new Promise(resolve =>
          socket.addEventListener('open', resolve, {once: true})
        )
      );
      const results = [];
      for (const [method, params] of [['topic.list', {}], ...requests]) {
        const id = String(results.length);
        results.push(
          await next(
            new Promise(resolve => {
              function receive({data}) {
                const frame = JSON.parse(data);
                if (frame.id !== id) return;
                socket.removeEventListener('message', receive);
                resolve(frame.result ?? frame.error);
              }
              socket.addEventListener('message', receive);
              socket.send(JSON.stringify({jsonrpc: '2.0', id, method, params}));
            })
          )
        );
      }
      return results.slice(1);
    } finally {
      socket.close();
    }
  }, requests);
}

function trackRecovery() {
  const states = (window.recoveryStates = []);
  const sample = () => {
    const status = document.querySelector('#chat-status')?.textContent;
    const notice = document.querySelector('#notice')?.textContent ?? '';
    const warning =
      /Delivery wasn’t confirmed|Check delivery before dismissing|isn’t in history/.test(
        notice
      );
    const action = ['resume-sending', 'copy-delivery', 'dismiss-delivery'].some(
      id => document.getElementById(id)?.getClientRects().length
    );
    if (status || warning || action) {
      const state = JSON.stringify({status, warning, action});
      if (states.at(-1) !== state) states.push(state);
    }
  };
  new MutationObserver(sample).observe(document, {
    attributes: true,
    childList: true,
    characterData: true,
    subtree: true
  });
  sample();
}

await run('delivery-restart', async ({context, page, screenshot}) => {
  const attempts = [],
    faults = new Map();
  const storage = 'channels.webapp.drafts.v1';
  const model = process.env.CHANNELS_TEST_MODEL;
  const check = target => button(target, 'Check delivery');
  const dismiss = target => button(target, 'Dismiss unconfirmed message');
  const copy = target => button(target, 'Copy unconfirmed text');
  const verified = (target, text) =>
    target
      .getByRole('article', {name: 'User', exact: true})
      .getByText(text, {exact: true});
  const report = target => target.locator('#notice');
  let holdProof, releaseProof, refuseHistory, failProofPage;
  async function quiet(target, label) {
    const states = await target.evaluate(() =>
      window.recoveryStates.map(state => JSON.parse(state))
    );
    assert.ok(states.length, `${label}: the rendered states were sampled`);
    assert.deepEqual(
      states.filter(({warning, action}) => warning || action),
      [],
      `${label}: no uncertainty warning or action flashed`
    );
    return [...new Set(states.map(({status}) => status))];
  }
  const proofPage = await context.newPage();
  await proofPage.goto(`${origin}/channels-icon.svg`);

  async function watch(target) {
    await target.routeWebSocket('**/api/ws?*', browser => {
      const server = browser.connectToServer();
      const submissions = new Map();
      let blockSession, proofRequest;
      const refuseRead = ({id}) =>
        browser.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: {code: -32000, message: 'Fixture read unavailable'}
          })
        );
      browser.onMessage(raw => {
        const frame = JSON.parse(raw);
        if (
          target === page &&
          frame.method === 'topic.history' &&
          frame.params.session_id === refuseHistory
        ) {
          refuseHistory = undefined;
          return refuseRead(frame);
        }
        if (frame.method === 'topic.delivery-check') {
          if (target === failProofPage) {
            failProofPage = undefined;
            return refuseRead(frame);
          }
          if (target === page && frame.params.submission_id === holdProof)
            proofRequest = frame.id;
        }
        if (frame.method !== 'prompt.submit') return server.send(raw);
        const mode = faults.get(frame.params.text);
        const attempt = {params: frame.params, mode};
        attempts.push(attempt);
        submissions.set(frame.id, attempt);
        if (mode === 'before') return;
        if (mode === 'dropped') {
          void browser.close({code: 1011, reason: 'fixture lost frame'});
          return;
        }
        if (mode === 'late') {
          attempt.forward = () => server.send(raw);
          return;
        }
        if (mode === 'after') blockSession = frame.params.session_id;
        server.send(raw);
      });
      server.onMessage(raw => {
        const frame = JSON.parse(raw);
        if (proofRequest && frame.id === proofRequest) {
          proofRequest = holdProof = undefined;
          releaseProof = () => browser.send(raw);
          return;
        }
        const attempt = submissions.get(frame.id);
        if (attempt) {
          attempt.answer = frame.result ?? frame.error;
          submissions.delete(frame.id);
          if (attempt.mode === 'after') return;
        }
        if (
          frame.params?.session_id === blockSession &&
          frame.method === 'event'
        )
          return;
        // Only the original socket misses the accepted input. Reload speaks to
        // the unchanged stock transcript without any response substitution.
        if (
          blockSession &&
          frame.result?.session_id === blockSession &&
          frame.result.rows
        ) {
          const ids = new Set(
            attempts
              .filter(item => item.mode === 'after')
              .map(item => item.params.submission_id)
          );
          frame.result.rows = frame.result.rows.filter(
            row => !ids.has(row.display_metadata?.submission_id)
          );
          delete frame.result.reset;
          return browser.send(JSON.stringify(frame));
        }
        browser.send(raw);
      });
    });
  }
  const attemptFor = text =>
    eventually(
      () => attempts.find(({params}) => params.text === text),
      `one browser frame for ${text}`
    );
  const journal = (target, submission) =>
    target.evaluate(
      ({storage, submission}) =>
        JSON.parse(sessionStorage.getItem(storage))?.[2]?.find(
          row => row[2] === submission
        ),
      {storage, submission}
    );
  const describe = async () =>
    (await inspect(proofPage, [['runtime.describe', {}]]))[0];
  const lookup = async (attempt, origin, overrides = {}) =>
    (
      await inspect(proofPage, [
        [
          'topic.delivery-check',
          {
            session_id: attempt.params.topic_id,
            target: attempt.params.session_id,
            submission_id: attempt.params.submission_id,
            origin,
            ...overrides
          }
        ]
      ])
    )[0];
  const stockRows = async attempt => {
    const p = attempt.params;
    const [, transcript] = await inspect(proofPage, [
      ['topic.history', {session_id: p.topic_id}],
      ['session.transcript', {session_id: p.session_id, limit: 30}]
    ]);
    return transcript.rows.filter(
      row =>
        row.role === 'user' &&
        row.display_metadata?.submission_id === p.submission_id
    );
  };
  async function restart() {
    assert.equal(
      (
        await fetch(`${model}/wings-release/candidate`, {
          signal: AbortSignal.timeout(16_000)
        })
      ).status,
      204
    );
    await eventually(async () => {
      try {
        return (await proofPage.request.get(`${origin}/api/auth/me`)).ok();
      } catch {
        return false;
      }
    }, 'Authenticated proxy is back after SIGTERM');
  }
  async function send(target, text, mode) {
    if (mode) faults.set(text, mode);
    await draft(target).fill(text);
    await button(target, 'Send').click();
    return attemptFor(text);
  }

  await watch(page);
  const legacyText = 'Check the morning observations';
  const newest = 'My newer draft';
  const baseline = process.env.CHANNELS_DELIVERY_MATCHED === '1';
  let legacy;
  if (baseline) {
    await createTopic(page, 'Morning notes');
    legacy = await send(page, legacyText, 'dropped');
    await check(page).waitFor();
    await draft(page).fill(newest);
    await check(page).click();
    await dismiss(page).waitFor();
    await screenshot('before');
    assert.equal((await journal(page, legacy.params.submission_id)).length, 8);
    assert.equal((await stockRows(legacy)).length, 0);
    const documentUrl = `${origin}/`;
    const oldDocument = await context.request.get(documentUrl);
    assert.ok(oldDocument.ok());
    await restart();
    await check(page).waitFor();
    assert.equal(
      await copy(page).isVisible(),
      false,
      'The open #155 document was not silently replaced'
    );
    const mixed = await context.newPage();
    await mixed.route(documentUrl, route =>
      route.fulfill({response: oldDocument})
    );
    await mixed.goto(page.url());
    await status(mixed, 'Ready');
    assert.equal(await mixed.locator('#copy-delivery').count(), 0);
    await mixed.close();
    await page.reload();
    await check(page).waitFor();
    await check(page).click();
    await copy(page).waitFor();
    await screenshot('after');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await copy(page).click();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      legacyText
    );
    assert.equal(await draft(page).inputValue(), newest);
    assert.equal(
      (await journal(page, legacy.params.submission_id))[3],
      'attempted'
    );
    assert.equal(await dismiss(page).isVisible(), true);
    refuseHistory = legacy.params.topic_id;
    await check(page).click();
    await status(page, 'History unavailable');
    await copy(page).waitFor();
    assert.equal(await check(page).isVisible(), true);
    await copy(page).click();
    await report(page).getByText(/Copied/).waitFor();
    await dismiss(page).click();
    assert.doesNotMatch(await report(page).textContent(), /Copied/);
  }
  const opened = await describe();
  const boot = opened.wings_delivery_origin;
  assert.match(boot, /^[a-f0-9]{32}$/);

  // WebSocket.send fails synchronously: no network frame and an editable exact draft.
  await createTopic(page, 'Dispatch failure');
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (raw) {
      if (JSON.parse(raw).method === 'prompt.submit') {
        WebSocket.prototype.send = send;
        throw new DOMException(
          'Fixture socket cannot send',
          'InvalidStateError'
        );
      }
      return send.call(this, raw);
    };
  });
  const sync = 'Preserve my exact unsent text';
  await draft(page).fill(sync);
  await button(page, 'Send').click();
  await report(page)
    .getByText(/Not sent/)
    .waitFor();
  assert.equal(await draft(page).inputValue(), sync);
  assert.equal(attempts.filter(a => a.params.text === sync).length, 0);

  await createTopic(page, 'Socket still alive');
  const late = await send(page, 'Release one buffered send', 'late');
  assert.deepEqual(await lookup(late, boot), {not_submitted: false});
  late.forward();
  await verified(page, late.params.text).waitFor();
  await status(page, 'Ready');

  // Real stock accepts one message; another browser's ordinary Send races its
  // execution, and a distinct queued frame is lost before reaching the proxy.
  const committed = await context.newPage();
  await watch(committed);
  await createTopic(committed, 'Accepted while reconnecting');
  const acceptedTopic = committed.url();
  const competing = await context.newPage();
  await watch(competing);
  await competing.goto(acceptedTopic);
  await status(competing, 'Ready');
  const race = await send(competing, 'Draft racing a competing writer', 'late');
  const accepted = await send(
    committed,
    'Timeline first turn while Wings restarts',
    'after'
  );
  const acknowledged = await eventually(
    () => accepted.answer,
    'Stock ACK withheld from browser'
  );
  assert.match(acknowledged.admission_id, /^[a-f0-9]{32}$/);
  const [scope, , deliveryRows] = await committed.evaluate(
    key => JSON.parse(sessionStorage.getItem(key)),
    storage
  );
  const sent = deliveryRows.find(
    row => row[2] === accepted.params.submission_id
  );
  assert.equal(
    sent[4],
    null,
    'Browser did not receive the real stock acknowledgement'
  );
  const legacyAccepted = await context.newPage();
  // The exact v1 tuple a prior Wings build would keep with a known receipt.
  const legacyRow = [...sent.slice(0, 8)];
  legacyRow[3] = 'accepted';
  legacyRow[4] = acknowledged.admission_id;
  await legacyAccepted.addInitScript(
    ({storage, data}) => {
      sessionStorage.setItem(storage, JSON.stringify(data));
    },
    {storage, data: [scope, [], [legacyRow]]}
  );
  race.forward();
  await eventually(
    () => race.answer?.data?.reason === 'topic_busy',
    'Actual proxy busy refusal'
  );
  await report(competing)
    .getByText(/Not sent/)
    .waitFor();
  assert.equal(await draft(competing).inputValue(), race.params.text);
  await competing.close();

  const queued = await context.newPage();
  await watch(queued);
  await queued.goto(acceptedTopic);
  await status(queued, 'Receiving reply');
  const queuedText = 'Queue observations after the running reply';
  faults.set(queuedText, 'before');
  await draft(queued).fill(queuedText);
  await draft(queued).press('Control+Enter');
  const queue = await attemptFor(queuedText);
  assert.equal(queue.params.require_idle, false);

  await createTopic(page, 'Not forwarded during restart');
  const originalPicker = await attachmentPicker(page);
  await originalPicker.setFiles({
    name: 'original.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Keep original attachment')
  });
  const originalAttachment = button(page, 'Remove original.txt');
  await originalAttachment.waitFor();
  const unsent = await send(
    page,
    'Keep this original with its newer draft',
    'before'
  );
  const lostRow = await journal(page, unsent.params.submission_id);
  assert.equal(lostRow[8], boot);
  holdProof = unsent.params.submission_id;
  await draft(page).fill(newest);
  const chooser = await attachmentPicker(page);
  await chooser.setFiles({
    name: 'newer.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Keep newer attachment')
  });
  const attachment = button(page, 'Remove newer.txt');
  await attachment.waitFor();
  for (const target of [page, committed, queued])
    await target.evaluate(trackRecovery);
  await committed.addInitScript(trackRecovery);
  await legacyAccepted.addInitScript(trackRecovery);
  await restart();
  assert.equal((await fetch(`${model}/release`, {method: 'POST'})).status, 204);
  const reopened = await describe();
  assert.notEqual(reopened.wings_delivery_origin, boot);
  assert.equal(
    reopened.instance_id,
    opened.instance_id,
    'Same stock Hermes kept running'
  );
  assert.deepEqual(await lookup(unsent, boot), {not_submitted: true});
  assert.deepEqual(await lookup(unsent, 'f'.repeat(32)), {
    not_submitted: false
  });
  assert.deepEqual(
    await lookup(unsent, boot, {target: accepted.params.session_id}),
    {not_submitted: false}
  );
  const wrongTopic = await lookup(unsent, boot, {
    session_id: `topic-${'f'.repeat(32)}`
  });
  assert.equal(wrongTopic.data?.reason, 'topic_not_listed');
  assert.deepEqual(await lookup(accepted, boot), {not_submitted: false});
  assert.deepEqual(
    await lookup(race, boot),
    {not_submitted: false},
    'Pre-forward guidance is not proof of acceptance'
  );
  await eventually(
    () => releaseProof,
    'Authenticated non-submission proof held'
  );
  await status(page, 'Checking delivery…');
  assert.equal(await check(page).isVisible(), false);
  await screenshot('checking-no-warning');
  releaseProof();
  const acceptedBeforeReload = await quiet(
    committed,
    'Accepted during restart'
  );

  await committed.reload();
  await verified(committed, accepted.params.text).waitFor();
  await status(committed, 'Ready');
  await eventually(
    async () => !(await journal(committed, accepted.params.submission_id)),
    'Accepted old outbox settled from exact history'
  );
  assert.equal(await dismiss(committed).isVisible(), false);
  const acceptedAfterReload = await quiet(committed, 'Accepted on refresh');
  await legacyAccepted.goto(acceptedTopic);
  await verified(legacyAccepted, accepted.params.text).waitFor();
  await status(legacyAccepted, 'Ready');
  await eventually(
    async () => !(await journal(legacyAccepted, accepted.params.submission_id)),
    'Legacy admitted entry settled without new provenance'
  );
  assert.equal(await dismiss(legacyAccepted).isVisible(), false);
  const legacyStates = await quiet(
    legacyAccepted,
    'Legacy accepted on refresh'
  );
  await legacyAccepted.close();
  await eventually(
    async () => (await draft(queued).inputValue()) === queuedText,
    'Lost Queue restored without sending'
  );
  assert.equal(await dismiss(queued).isVisible(), false);
  const queueStates = await quiet(queued, 'Queued during restart');

  await button(page, 'Recover unsent draft').waitFor();
  assert.equal(await draft(page).inputValue(), newest);
  assert.equal(await attachment.isVisible(), true);
  assert.equal(await dismiss(page).isVisible(), false);
  assert.equal(await button(page, 'Recover unsent draft').isEnabled(), false);
  assert.doesNotMatch(await report(page).textContent(), /intact/);
  const unsentStates = await quiet(page, 'Proven unsent during restart');
  await screenshot('proven-unsent');
  await attachment.click();
  await draft(page).fill('');
  await button(page, 'Recover unsent draft').click();
  assert.equal(await draft(page).inputValue(), unsent.params.text);
  assert.equal(await originalAttachment.isVisible(), true);
  await originalAttachment.click();
  await page.reload();
  await status(page, 'Ready');
  assert.equal(await draft(page).inputValue(), unsent.params.text);

  // A reload can retain the exact attempt but not its text or file bytes.
  const noText = await context.newPage();
  await watch(noText);
  failProofPage = noText;
  await noText.addInitScript(
    ({storage, data}) => sessionStorage.setItem(storage, JSON.stringify(data)),
    {
      storage,
      data: [scope, [], [lostRow.map((value, i) => (i === 7 ? null : value))]]
    }
  );
  await noText.goto(page.url());
  await check(noText).waitFor();
  assert.match(await report(noText).textContent(), /Could not check delivery/);
  assert.equal(await dismiss(noText).isVisible(), false);
  await check(noText).click();
  await button(noText, 'Dismiss unsent message').waitFor();
  assert.match(await report(noText).textContent(), /text wasn’t saved/);
  assert.match(
    await report(noText).textContent(),
    /Attached files were not restored/
  );
  assert.doesNotMatch(await report(noText).textContent(), /intact/);
  assert.equal(await draft(noText).inputValue(), '');
  await noText.close();

  const evidence = {};
  for (const [kind, attempt, expected] of [
    ['buffered', late, 1],
    ['accepted', accepted, 1],
    ['notForwarded', unsent, 0],
    ['queue', queue, 0],
    ['busy', race, 0],
    ...(legacy ? [['legacy', legacy, 0]] : [])
  ]) {
    const rows = await stockRows(attempt);
    assert.equal(rows.length, expected, kind);
    assert.equal(
      attempts.filter(
        a => a.params.submission_id === attempt.params.submission_id
      ).length,
      1,
      kind
    );
    evidence[kind] = {
      submission: attempt.params.submission_id,
      row: rows[0]?.row_id ?? null
    };
  }
  evidence.accepted.admission = acknowledged.admission_id;
  return {
    boot,
    resumedBoot: reopened.wings_delivery_origin,
    quietRecovery: {
      acceptedBeforeReload,
      acceptedAfterReload,
      legacyStates,
      queueStates,
      unsentStates
    },
    evidence,
    submittedFrames: attempts.length
  };
});
