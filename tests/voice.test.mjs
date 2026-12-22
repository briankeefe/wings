import assert from 'node:assert/strict';
import test from 'node:test';
import {startVoice} from '../src/voice.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

function replace(t, object, key, value) {
  const previous = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, {value, configurable: true});
  t.after(() => {
    if (previous) Object.defineProperty(object, key, previous);
    else delete object[key];
  });
}

function browser(t, {engine = 'hermes', capture} = {}) {
  let port;
  let analyser;
  const requests = [],
    turns = [],
    statuses = [],
    levels = [],
    captions = [],
    endings = [],
    audio = [];
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    stop() {
      this.stopped = true;
    }
  });
  const stream = {getAudioTracks: () => [track], getTracks: () => [track]};
  const context = {
    currentTime: 0,
    destination: {},
    audioWorklet: {addModule: async () => {}},
    resume: async () => {},
    async close() {
      this.closed = true;
    },
    createMediaStreamSource: () => ({connect() {}, disconnect() {}}),
    createAnalyser() {
      return (analyser = {
        rms: 0,
        connect(target) {
          this.target = target;
        },
        getFloatTimeDomainData(samples) {
          samples.fill(this.rms);
        }
      });
    },
    createGain: () => ({gain: {value: 1}, connect() {}, disconnect() {}}),
    decodeAudioData: async () => ({}),
    createBufferSource() {
      return {
        connect() {},
        disconnect() {},
        start() {
          audio.push(this);
        },
        stop() {
          this.stopped = true;
          this.onended();
        }
      };
    }
  };
  replace(t, navigator, 'mediaDevices', {
    async getUserMedia(options) {
      assert.equal(options.audio.echoCancellation, true);
      return capture ? capture.then(() => stream) : stream;
    }
  });
  replace(t, globalThis, 'AudioContext', function () {
    return context;
  });
  replace(
    t,
    globalThis,
    'AudioWorkletNode',
    class extends EventTarget {
      constructor() {
        super();
        this.port = port = {
          close() {
            this.closed = true;
          }
        };
      }
      connect() {}
      disconnect() {}
    }
  );
  replace(t, globalThis, 'fetch', async (path, {body, signal}) => {
    requests.push({path, body: JSON.parse(body), signal});
    const data = path.endsWith('/transcribe')
      ? {transcript: 'hello'}
      : path.endsWith('/speak')
        ? {data_url: 'data:audio/wav;base64,AA=='}
        : {sdp: 'subscription answer'};
    return {ok: true, json: async () => data};
  });
  const call = startVoice({
    engine,
    onTurn: (...args) => turns.push(args),
    onStatus: text => statuses.push(text),
    onLevel: level => levels.push(level),
    onCaption: (...args) => captions.push(args),
    onEnd: text => endings.push(text)
  });
  t.after(call.end);
  return {
    call,
    context,
    track,
    requests,
    turns,
    statuses,
    levels,
    captions,
    endings,
    audio,
    playback(rms, samples = 1) {
      analyser.rms = rms;
      for (let index = 0; index < samples; index++) t.mock.timers.tick(60);
      return rms * (analyser.target.gain?.value ?? 1);
    },
    frame(rms, count) {
      const samples = new Int16Array(320).fill(Math.round(rms * 32768));
      for (let index = 0; index < count; index++) {
        context.currentTime += 0.02;
        port.onmessage({data: {rms, samples, time: context.currentTime}});
      }
    }
  };
}

test('Hermes captures PCM with preroll, streams a sentence once and serializes barge-in', async t => {
  const {
    call,
    track,
    requests,
    turns,
    statuses,
    levels,
    endings,
    audio,
    frame
  } = browser(t);
  await tick();
  assert.equal(statuses.at(-1), 'Listening');
  frame(0.001, 50);
  frame(0.04, 2); // A transient isn't a turn.
  frame(0.001, 40);
  assert.equal(requests.length, 0);
  call.mute(true);
  frame(0.15, 30);
  assert.equal(track.enabled, false);
  assert.equal(levels.at(-1), 0);
  frame(0.001, 40);
  call.mute(false);
  assert.equal(track.enabled, true);
  frame(0.001, 12);
  frame(0.08, 12);
  frame(0.001, 32);
  await tick();
  assert.deepEqual(turns, [['hello', {voice_turn: true}]]);
  const [capture] = requests;
  assert.equal(capture.path, '/api/audio/transcribe');
  const [, base64] = /^data:audio\/wav;base64,(.*)$/.exec(
    capture.body.data_url
  );
  const wav = Buffer.from(base64, 'base64');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(
    wav.readInt16LE(44),
    33,
    'quiet frame before speech was included'
  );
  assert.equal(
    wav.readInt16LE(44 + 8 * 320 * 2),
    2621,
    'first voiced frame was preserved'
  );

  call.reply('First sentence. Second', false);
  call.reply('First sentence. Second sentence', false);
  await tick();
  assert.deepEqual(requests[1].body, {text: 'First sentence.'});
  assert.equal(audio.length, 1);
  frame(0.08, 12);
  frame(0.001, 32);
  assert.equal(audio[0].stopped, true);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(
    requests.length,
    2,
    'a second utterance waits for the first turn'
  );
  call.reply('First sentence. Second sentence.', true);
  await tick();
  assert.equal(turns.length, 2);
  assert.equal(
    requests[2].path,
    '/api/audio/transcribe',
    'old speech was not resumed'
  );
  call.reply('', true);
  assert.equal(statuses.at(-1), 'Listening');
  call.end();
  call.end();
  assert.equal(track.stopped, true);
  assert.deepEqual(endings, []);
  await tick();
  assert.deepEqual(endings, ['']);
});

test('Hermes captions follow the source and Interrupt discards the rest of the reply', async t => {
  t.mock.timers.enable({apis: ['setInterval']});
  const {
    call,
    audio,
    captions,
    statuses,
    levels,
    requests,
    frame,
    playback,
    turns
  } = browser(t);
  await tick();
  frame(0.08, 12);
  frame(0.001, 32);
  await tick();
  assert.deepEqual(captions.at(-1), ['hello', '']);
  assert.equal(statuses.at(-1), 'Thinking');

  call.reply('One. Two. Three. ', false);
  assert.equal(statuses.at(-1), 'Thinking', 'a TTS request is not playback');
  await tick();
  assert.equal(statuses.at(-1), 'Speaking');
  assert.deepEqual(captions.at(-1), ['One.', 'Two.']);
  call.mute(true);
  assert.equal(statuses.at(-1), 'Speaking');
  assert.equal(playback(0.12), 0.12);
  assert.ok(levels.at(-1) > 0.7);
  audio[0].onended();
  await tick();
  assert.deepEqual(captions.at(-1), ['Two.', 'Three.']);

  call.interrupt();
  assert.equal(audio[1].stopped, true);
  assert.deepEqual(captions.at(-1), ['', '']);
  assert.equal(statuses.at(-1), 'Muted');
  call.reply('One. Two. Three. Four.', true);
  await tick();
  assert.deepEqual(
    requests.slice(1).map(request => request.body.text),
    ['One.', 'Two.']
  );

  call.mute(false);
  frame(0.08, 12);
  frame(0.001, 32);
  await tick();
  assert.equal(turns.length, 2);
  const long = 'word '.repeat(90);
  call.reply(long, false);
  await tick();
  assert.ok(captions.at(-1)[0].length <= 300);
  assert.equal(
    statuses.at(-1),
    'Speaking',
    'a long sentence need not finish first'
  );
  call.reply(`${long}finished.`, true);
  const [current, upcoming] = captions.at(-1);
  assert.equal(`${current} ${upcoming}`, `${long}finished.`);
});

test('hanging up during permission stops late input and never calls back synchronously', async t => {
  const {promise, resolve} = Promise.withResolvers();
  const {call, track, context, endings, requests, turns} = browser(t, {
    capture: promise
  });
  call.end();
  assert.deepEqual(endings, []);
  resolve();
  await tick();
  assert.deepEqual(endings, ['']);
  assert.equal(track.stopped, true);
  assert.equal(context.closed, true);
  assert.deepEqual(requests, []);
  assert.deepEqual(turns, []);
});

test('ChatGPT Live hands off one request per utterance and speaks results in frameless UTF-8 frames', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date']});
  const sent = [];
  const channel = Object.assign(new EventTarget(), {
    readyState: 'connecting',
    send: text => sent.push(JSON.parse(text)),
    close() {
      this.readyState = 'closed';
    }
  });
  const negotiated = Promise.withResolvers();
  let peer;
  replace(
    t,
    globalThis,
    'RTCPeerConnection',
    class extends EventTarget {
      constructor() {
        super();
        peer = this;
      }
      iceGatheringState = 'complete';
      addTrack() {}
      createDataChannel(label) {
        assert.equal(label, 'oai-events');
        return channel;
      }
      async createOffer() {
        return {type: 'offer', sdp: 'mic offer'};
      }
      async setLocalDescription(value) {
        this.localDescription = value;
      }
      async setRemoteDescription(value) {
        this.remoteDescription = value;
        negotiated.resolve();
      }
      close() {
        this.closed = true;
      }
    }
  );
  replace(t, globalThis, 'MediaStream', class {});
  const {
    call,
    requests,
    track,
    turns,
    statuses,
    endings,
    captions,
    levels,
    playback
  } = browser(t, {engine: 'gpt-live'});
  function event(payload) {
    channel.dispatchEvent(
      new MessageEvent('message', {data: JSON.stringify(payload)})
    );
  }
  const words = text => event({type: 'input_transcript.added', item: {text}});
  const speaks = text => event({type: 'output_transcript.added', item: {text}});
  const delegate = id =>
    event({
      type: 'delegation.created',
      item: {id, type: 'delegation', target: 'client'}
    });
  // Dynamic import and SDP negotiation use actual microtask/IO scheduling.
  await negotiated.promise;
  assert.deepEqual(
    requests.map(({path, body}) => ({path, body})),
    [{path: '/api/audio/voice-live/session', body: {sdp: 'mic offer'}}]
  );
  assert.deepEqual(peer.remoteDescription, {
    type: 'answer',
    sdp: 'subscription answer'
  });
  channel.readyState = 'open';
  channel.dispatchEvent(new Event('open'));
  event({type: 'session.started'});
  peer.dispatchEvent(
    Object.assign(new Event('track'), {track: {kind: 'audio'}})
  );
  assert.equal(statuses.at(-1), 'Listening');

  delegate('first'); // A hand-off may arrive before the transcript catches up.
  words('Please ');
  words('find it');
  assert.deepEqual(captions.at(-1), ['Please find it', '']);
  delegate('first');
  t.mock.timers.tick(1500);
  assert.deepEqual(turns, [
    [
      'Please find it',
      {surface: 'voice-live', voice_context: 'User: Please find it'}
    ]
  ]);
  words('Now save it');
  delegate('second');
  t.mock.timers.tick(1500);
  assert.equal(turns.length, 1);
  call.reply('Working.', false);
  assert.equal(sent.length, 0);
  const result = 'a'.repeat(499) + '🙂é' + 'b'.repeat(600);
  call.reply(result, true);
  assert.equal(turns.length, 2);
  assert.equal(turns[1][0], 'Now save it');
  assert.equal(sent.map(frame => frame.content[0].text).join(''), result);
  for (const frame of sent) {
    assert.equal(frame.type, 'delegation.context.append');
    assert.equal(frame.delegation_item_id, 'first');
    assert.equal(frame.channel, 'speakable');
    assert.ok(Buffer.byteLength(frame.content[0].text) <= 500);
  }
  speaks('Let me check.');
  playback(0);
  assert.deepEqual(captions.at(-1), ['Now save it', '']);
  assert.equal(statuses.at(-1), 'Thinking');
  assert.equal(playback(0.12), 0.12);
  assert.equal(statuses.at(-1), 'Speaking');
  assert.deepEqual(captions.at(-1), ['Let me check.', '']);
  call.mute(true);
  assert.equal(
    playback(0.12),
    0.12,
    'muting the microphone leaves speaker audio on'
  );
  assert.ok(levels.at(-1) > 0.7);
  const beforeInterrupt = sent.length;
  call.interrupt();
  assert.equal(
    sent.length,
    beforeInterrupt,
    'interrupt does not invent a wire event'
  );
  assert.equal(statuses.at(-1), 'Muted');
  assert.deepEqual(captions.at(-1), ['', '']);
  event({
    type: 'turn.done',
    turn: {role: 'assistant', transcript: 'Let me check.'}
  });
  assert.equal(
    playback(0.12, 6),
    0,
    'turn.done does not release queued RTP audio'
  );
  call.mute(false);
  words('Still listening');
  assert.deepEqual(captions.at(-1), ['Still listening', '']);
  playback(0, 5);
  call.reply('Saved.', true);
  assert.equal(sent.at(-1).delegation_item_id, 'second');
  speaks('Saved.');
  assert.equal(playback(0.12), 0.12, 'the next reply is audible');
  assert.equal(statuses.at(-1), 'Speaking');
  assert.deepEqual(captions.at(-1), ['Saved.', '']);
  call.mute(true);
  assert.equal(track.enabled, false);
  assert.equal(sent.at(-1).type, 'input_audio.pause');
  delegate('muted');
  words('Do not send');
  t.mock.timers.tick(1500);
  assert.equal(turns.length, 2);
  call.end();
  assert.equal(track.stopped, true);
  assert.equal(sent.at(-1).type, 'session.close');
  event({type: 'session.closed'});
  await tick();
  assert.equal(peer.closed, true);
  assert.deepEqual(endings, ['']);
});
