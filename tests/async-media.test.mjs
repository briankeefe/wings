import assert from 'node:assert/strict';
import {test} from 'node:test';
import {HermesClient} from '../src/hermes-client.js';

// Synthetic transport only; rendering/proof discovery use the deployed Wings client.
for (const scenario of [
  'ordinary', 'async', 'live-async', 'pending-async', 'ordinary-mismatch',
  'wrong-profile', 'wrong-session', 'wrong-admission', 'wrong-result-session',
  'wrong-user', 'forged-rows', 'arbitrary-media', 'untyped-live', 'cursor-late',
  'media-only', 'mismatched-proof-submission', 'wrong-producer'
]) {
  test(`reopen MEDIA attachment: ${scenario}`, async t => {
    const root = `topic-${'a'.repeat(32)}`;
    const sid = `local-${'b'.repeat(64)}`;
    const admission = 'c'.repeat(32), submission = 'd'.repeat(32);
    const producer = JSON.stringify(['async_delegation', 'deleg_fixture', '']);
    const profile = '/synthetic-profile';
    const file = {name: 'result.png', type: 'image/png', url: `/media/outputs/${'e'.repeat(64)}/result.png`};
    const text = `${scenario === 'media-only' ? '' : 'Finished.\n'}MEDIA: ${profile}/cache/generated/files/result.png`;
    const asyncInput = !scenario.startsWith('ordinary') && scenario !== 'untyped-live';
    const live = ['live-async', 'pending-async', 'untyped-live', 'wrong-producer'].includes(scenario);
    let published = false;
    const rows = [
      {row_kind: 'message', role: 'user', row_id: 10, text: 'Synthetic completed job',
        ...(asyncInput ? {display_kind: 'async_delegation_complete',
          ...(live || scenario === 'cursor-late' ? {} : {
            channel_admission: {admission_id: admission, final_row_id: 11}
          })} : scenario === 'untyped-live' ? {} : {display_metadata: {submission_id: submission}})},
      {row_kind: 'message', role: 'assistant', row_id: 11, text}
    ];
    const calls = [];
    let activeSocket;
    class Socket extends EventTarget {
      static OPEN = 1;
      protocol = 'hermes-gateway-v1';
      readyState = 1;
      constructor() {
        super();
        activeSocket = this;
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      close() {}
      send(raw) {
        const {id, method, params} = JSON.parse(raw);
        calls.push(method);
        const results = {
          'runtime.describe': {profile_id: profile},
          'topic.history': {segments: [sid], target: sid},
          'session.resume': {
            session_id: sid, replay_epoch: 'fixture-epoch', last_sequence: 0,
            authority_epoch: 1, execution_generation: 1, running: false,
            pending: ['pending-async', 'ordinary-mismatch'].includes(scenario) ? [{
              admission_id: admission, status: 'queued',
              ref: {profile_id: profile, session_id: sid},
              input_id: scenario === 'pending-async' ? producer : 'f'.repeat(32)
            }] : [],
            messages: [{...rows[0], content: rows[0].text, _db_persisted: true,
              message_id: asyncInput ? producer : admission}]
          },
          'session.transcript': {
            session_id: sid, rows: params.cursor ? [] : rows, reset: false,
            next_cursor: params.order === 'oldest' ? 'fixed-stock-cursor' : undefined,
            ...(params.cursor && published && {channel_admissions: [[10, admission, 11]]})
          },
          'prompt.receipt': {
            admission_id: scenario === 'wrong-admission' ? 'f'.repeat(32) : admission,
            ref: {profile_id: scenario === 'wrong-profile' ? '/other-profile' : profile,
              session_id: scenario === 'wrong-session' ? 'local-other' : sid},
            status: 'terminal', outcome: 'completed',
            result: {session_id: scenario === 'wrong-result-session' ? 'local-other' : sid, final_response: text,
              persisted_turn: {complete: false, user_row_id: scenario === 'wrong-user' ? 9 : 10,
                final_assistant_row_id: scenario === 'forged-rows' ? 99 : 11,
                ...(scenario === 'mismatched-proof-submission' && {submission_id: submission}),
                row_ids: [10, scenario === 'forged-rows' ? 99 : 11]},
              ...(scenario === 'arbitrary-media' ? {} : {channel_files: [file]})}
          }
        };
        assert.ok(Object.hasOwn(results, method), method);
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({jsonrpc: '2.0', id, result: results[method]})
        })));
      }
    }
    t.mock.method(globalThis, 'fetch', async () => Response.json({ticket: 'synthetic'}));
    const socket = globalThis.WebSocket, window = globalThis.window;
    globalThis.WebSocket = Socket;
    globalThis.window = {location: {origin: 'http://localhost'}};
    t.after(() => {globalThis.WebSocket = socket; globalThis.window = window;});
    // Fresh clients model cold reopening, not a surviving in-memory admission map.
    for (let reopen = 0; reopen < 2; reopen++) {
      const client = new HermesClient({});
      try {
        await client.connect();
        if (['wrong-profile', 'wrong-session', 'wrong-admission'].includes(scenario)) {
          await assert.rejects(client.openTopic(root), /receipt destination mismatch/);
          continue;
        }
        published = false;
        const cache = scenario === 'cursor-late'
          ? {entry: {target: sid, segments: [sid], parts: [{
              cursor: 'fixed-stock-cursor', rows, size: rows.length
            }]}} : undefined;
        let view = await client.openTopic(root, cache);
        if (cache) {
          assert.deepEqual(view.messages.find(row => row.id === 11).files, []);
          published = true;
          view = await client.openTopic(root, cache);
        }
        if (live) {
          const types = scenario === 'pending-async'
            ? ['session.info', 'message.start', 'message.complete']
            : ['message.start', 'message.complete'];
          for (const [index, type] of types.entries()) {
            activeSocket.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({
              jsonrpc: '2.0', method: 'event', params: {
                session_id: sid, admission_id: admission, type, seq: index + 1,
                replay_epoch: 'fixture-epoch', authority_epoch: 1, execution_generation: 1,
                payload: {status: 'complete', outcome: 'completed', text,
                  ...(type === 'message.start' && asyncInput && {
                    display_kind: 'async_delegation_complete'
                  }),
                  ...(type === 'session.info' ? {
                    running: false, authority_epoch: 1, execution_generation: 1,
                    pending: [{admission_id: admission, status: 'queued',
                      ref: {profile_id: profile, session_id: sid},
                      input_id: producer}]
                  } : {}),
                  persisted_turn: {
                    user_row_id: 10, final_assistant_row_id: 11, row_ids: [10, 11],
                    ...(scenario === 'pending-async' && {submission_id: producer}),
                    ...(scenario === 'wrong-producer' && {submission_id: '["completion","fixture",1]'})
                  }}
              }
            })}));
          }
          view = await client.openTopic(root);
        }
        const reply = view.messages.find(row => row.id === 11);
        assert.equal(reply.text, scenario === 'media-only' ? '' : 'Finished.');
        assert.deepEqual(reply.files,
          ['forged-rows', 'arbitrary-media', 'wrong-result-session', 'wrong-user',
            'ordinary-mismatch', 'untyped-live', 'mismatched-proof-submission',
            'wrong-producer'].includes(scenario) ? [] : [file],
          `${scenario}: exact reply preview after cold reopen ${reopen}`);
        assert.equal(view.messages.filter(row => row.id === 11).length, 1);
        if (scenario === 'pending-async') {
          rows[0].channel_admission = {admission_id: admission, final_row_id: 11};
          const refreshed = await client.openTopic(root);
          assert.deepEqual(refreshed.messages.find(row => row.id === 11).files, [file]);
          assert.equal(refreshed.messages.filter(row => row.id === 11).length, 1);
        }
      } finally {
        client.close();
      }
    }
    if (scenario === 'ordinary') assert.equal(calls.filter(method => method === 'prompt.receipt').length, 2);
    if (['untyped-live', 'wrong-producer'].includes(scenario))
      assert.ok(!calls.includes('prompt.receipt'));
  });
}
