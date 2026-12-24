import assert from 'node:assert/strict';
import {test} from 'node:test';
import {HermesClient} from '../src/hermes-client.js';

test('shows live tools, then the exact settled history without exposing arguments or results', async t => {
  const root = `topic-${'a'.repeat(32)}`,
    sid = `local-${'b'.repeat(64)}`,
    admission = 'c'.repeat(32);
  const submission = 'd'.repeat(32);
  const profile = '/fixture';
  const exact = {
    complete: true,
    user_row_id: 1,
    final_assistant_row_id: 3,
    row_ids: [1, 2, 3]
  };
  const message = (role, row_id, text) => ({
    row_kind: 'message',
    role,
    row_id,
    text
  });
  const rows = [
    {
      ...message('user', 1, 'Check the schedule.'),
      display_metadata: {submission_id: submission}
    }
  ];
  const events = [];
  let running = false,
    socket;
  const emit = (type, payload) => {
    const event = {
      type,
      payload,
      session_id: sid,
      admission_id: admission,
      authority_epoch: 1,
      execution_generation: 1,
      replay_epoch: 'epoch',
      seq: events.length + 1
    };
    events.push(event);
    socket.receive({method: 'event', params: event});
  };
  class Socket extends EventTarget {
    static OPEN = 1;
    protocol = 'hermes-gateway-v1';
    readyState = 1;
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    receive(frame) {
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({jsonrpc: '2.0', ...frame})
        })
      );
    }
    close() {}
    send(raw) {
      const {id, method, params} = JSON.parse(raw);
      const results = {
        'runtime.describe': {profile_id: profile},
        'topic.history': {segments: [sid], target: sid},
        'session.resume': {
          session_id: sid,
          replay_epoch: 'epoch',
          last_sequence: events.length,
          authority_epoch: 1,
          execution_generation: 1,
          running,
          pending: [],
          messages: [
            {
              ...rows[0],
              _db_persisted: true,
              message_id: admission,
              display_metadata: {submission_id: submission}
            }
          ]
        },
        'session.events.since': {
          events: events.filter(event => event.seq > params.last_sequence)
        },
        'session.transcript': {
          session_id: sid,
          rows: params.cursor ? [] : rows,
          next_cursor: params.order === 'oldest' ? 'stable-prefix' : undefined,
          reset: false
        },
        'prompt.receipt': {
          admission_id: admission,
          ref: {profile_id: profile, session_id: sid},
          status: running || rows.length === 1 ? 'running' : 'terminal',
          outcome: 'completed',
          result: {
            session_id: sid,
            persisted_turn: exact,
            _messages_are_turn_suffix: true,
            messages: [
              {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'private-call-id',
                    function: {name: 'web_search', arguments: 'private query'}
                  },
                  {
                    id: 'unrecorded-private-call-id',
                    function: {name: 'web_search'}
                  }
                ]
              },
              {
                role: 'tool',
                tool_call_id: 'private-call-id',
                content: '{"error":"private result"}'
              }
            ]
          }
        }
      };
      assert.ok(Object.hasOwn(results, method), method);
      queueMicrotask(() => this.receive({id, result: results[method]}));
    }
  }
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ticket: 'fixture'})
  );
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => {
    globalThis.WebSocket = originalSocket;
  });
  globalThis.window = {location: {origin: 'http://localhost'}};
  t.after(() => {
    delete globalThis.window;
  });
  let client = new HermesClient({});
  t.after(() => client.close());
  await client.connect();
  assert.deepEqual(
    (await client.openTopic(root)).messages.map(row => row.role),
    ['user']
  );
  running = true;
  emit('message.start', {});
  emit('tool.start', {
    tool_id: 'private-call-id',
    name: 'web_search',
    args: {query: 'private query'}
  });
  assert.equal(client.execution(root, sid).running, true);
  assert.deepEqual(client.liveTurn(root, sid).calls, [
    {name: 'web_search', state: 'running'}
  ]);
  running = false;
  rows.push(
    {
      row_kind: 'message',
      role: 'tool',
      tool_call_id: 'private-call-id',
      name: 'web_search'
    },
    message('assistant', 3, 'Could not check.')
  );
  emit('message.complete', {
    persisted_turn: {...exact, submission_id: submission}
  });
  assert.equal(client.execution(root, sid).running, false);
  assert.equal(client.execution(root, sid).busy, true);
  emit('session.info', {
    running: false,
    pending: [],
    authority_epoch: 1,
    execution_generation: 1
  });
  assert.equal(client.execution(root, sid).busy, false);
  const verify = async entry => {
    const {messages, history} = await client.openTopic(root, {entry});
    assert.deepEqual(
      messages.map(row => row.role),
      ['user', 'activity', 'assistant']
    );
    assert.equal(messages[1].live, false);
    assert.deepEqual(messages[1].groups, [
      {label: 'Web search', count: 1, unrecorded: false},
      {label: 'Web search', count: 1, unrecorded: true}
    ]);
    assert.deepEqual(history.preview[1].groups, messages[1].groups);
    assert.doesNotMatch(
      JSON.stringify(history),
      /private-call-id|private query|private result|web_search/
    );
    return history;
  };
  const cached = await verify();
  assert.equal(cached.parts[0].cursor, 'stable-prefix');
  await verify(cached);
  client.close();
  client = new HermesClient({});
  await client.connect();
  await verify();
});
