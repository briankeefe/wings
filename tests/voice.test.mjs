import assert from 'node:assert/strict';
import test from 'node:test';
import {startVoice} from '../src/voice.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const speech = {data_url: 'data:audio/wav;base64,AA=='};
const first =
  'The first trail crosses a wooden bridge before climbing into the hills.';
const second =
  'The second trail follows the river until it reaches the old stone mill.';
const third =
  'The third trail ends at a quiet clearing with a view across the valley.';

function wavFrom(request) {
  const [, base64] = /^data:audio\/wav;base64,(.*)$/.exec(
    request.body.data_url
  );
  return Buffer.from(base64, 'base64');
}

function pcmFrames(wav) {
  return Array.from({length: (wav.length - 44) / 640}, (_, index) =>
    wav.readInt16LE(44 + index * 640)
  );
}

function replace(t, object, key, value) {
  const previous = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, {value, configurable: true});
  t.after(() => {
    if (previous) Object.defineProperty(object, key, previous);
    else delete object[key];
  });
}

function browser(t, {engine = 'hermes', capture, respond} = {}) {
  let port;
  let analyser;
  let elapsed = 0;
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
    get currentTime() {
      return elapsed / 1000;
    },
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
    decodeAudioData: async () => ({duration: 2}),
    createBufferSource() {
      return Object.assign(new EventTarget(), {
        connect() {},
        disconnect() {},
        start(when = 0) {
          this.startTime = Math.max(when, context.currentTime);
          audio.push(this);
        },
        stop() {
          this.stopped = true;
          queueMicrotask(() => this.finish());
        },
        finish() {
          if (this.ended) return;
          this.ended = true;
          this.onended?.();
          this.dispatchEvent(new Event('ended'));
        }
      });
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
    const request = {path, body: JSON.parse(body), signal};
    requests.push(request);
    const data =
      respond?.(request) ??
      (path.endsWith('/transcribe')
        ? {transcript: 'hello'}
        : path.endsWith('/speak')
          ? speech
          : {sdp: 'subscription answer'});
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
  function advance(ms) {
    elapsed += ms;
    for (const source of audio) {
      const end = source.startTime + source.buffer.duration;
      if (!source.stopped && Math.round(end * 1000) <= elapsed) source.finish();
    }
    t.mock.timers.tick(ms);
  }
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
    advance,
    playback(rms, samples = 1) {
      analyser.rms = rms;
      for (let index = 0; index < samples; index++) advance(60);
      return rms * (analyser.target.gain?.value ?? 1);
    },
    frame(rms, count) {
      const samples = new Int16Array(320).fill(Math.round(rms * 32768));
      for (let index = 0; index < count; index++) {
        advance(20);
        port.onmessage({data: {rms, samples, time: context.currentTime}});
      }
    }
  };
}

test('Hermes keeps natural pauses and preserves speech while an interrupted turn finishes', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  const lateSpeech = Promise.withResolvers();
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
  } = browser(t, {
    respond: request =>
      request.body.text === second ? lateSpeech.promise : undefined
  });
  await tick();
  assert.equal(statuses.at(-1), 'Listening');
  frame(0.001, 50);
  frame(0.04, 2); // A transient isn't a turn.
  frame(0.001, 100);
  assert.equal(requests.length, 0);
  call.mute(true);
  frame(0.15, 30);
  assert.equal(track.enabled, false);
  assert.equal(levels.at(-1), 0);
  frame(0.001, 40);
  call.mute(false);
  assert.equal(track.enabled, true);
  frame(0.001, 30);
  frame(0.08, 5);
  frame(0.001, 55); // 1.1 seconds is a pause, not end of turn.
  await tick();
  assert.equal(requests.length, 0);
  frame(0.12, 12);
  frame(0.001, 100);
  await tick();
  assert.deepEqual(turns, [['hello', {voice_turn: true}]]);
  const [capture] = requests;
  assert.equal(capture.path, '/api/audio/transcribe');
  const wav = wavFrom(capture);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  const pcm = pcmFrames(wav);
  assert.equal(pcm[0], 33, 'quiet before speech was included');
  assert.equal(
    pcm.find(sample => sample !== 33),
    2621,
    'first syllable was preserved'
  );
  assert.ok(pcm.includes(3932), 'speech after the pause was included');

  call.reply(`${first} The second`, false);
  await tick();
  assert.equal(statuses.at(-1), 'Speaking');
  call.reply(`${first} ${second} `, false);
  await tick();
  assert.deepEqual(
    requests.slice(1).map(request => request.body.text),
    [first, second]
  );
  assert.equal(audio.length, 1);
  frame(0.08, 9); // A loud 180 ms spike must not interrupt.
  frame(0.001, 10);
  frame(0.03, 30); // Sustained soft noise must not interrupt either.
  frame(0.001, 10);
  assert.equal(statuses.at(-1), 'Speaking');
  assert.ok(!audio[0].stopped);
  frame(0.08, 22);
  assert.equal(audio[0].stopped, true);
  assert.equal(requests[2].signal.aborted, true);
  lateSpeech.resolve(speech);
  frame(0.001, 100);
  frame(0.15, 12);
  frame(0.001, 100);
  await tick();
  assert.equal(audio.length, 1, 'audio arriving after barge-in must not play');
  assert.equal(
    requests.length,
    3,
    'a second utterance waits for the first turn'
  );
  assert.equal(turns.length, 1);
  call.reply(`${first} ${second} ${third}`, true);
  await tick();
  assert.deepEqual(turns.slice(1), [['hello', {voice_turn: true}]]);
  assert.equal(requests.length, 4);
  assert.equal(
    requests[3].path,
    '/api/audio/transcribe',
    'old speech was not resumed'
  );
  const pendingPcm = pcmFrames(wavFrom(requests[3]));
  assert.ok(
    pendingPcm.includes(2621) && pendingPcm.includes(4915),
    'the pending utterance kept both speech segments'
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

test('Hermes schedules contiguous speech ahead and moves captions at audible handoff', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  const firstSpeech = Promise.withResolvers();
  const {
    call,
    audio,
    advance,
    captions,
    statuses,
    levels,
    requests,
    frame,
    playback,
    turns
  } = browser(t, {
    respond: request =>
      request.body.text === first ? firstSpeech.promise : undefined
  });
  await tick();
  frame(0.08, 12);
  frame(0.001, 100);
  await tick();
  assert.deepEqual(captions.at(-1), ['hello', '']);
  assert.equal(statuses.at(-1), 'Thinking');

  call.reply(`${first} ${second} `, false);
  assert.equal(statuses.at(-1), 'Thinking', 'a TTS request is not playback');
  await tick();
  assert.deepEqual(
    requests.slice(1).map(request => request.body.text),
    [first],
    'only one synthesis runs at a time'
  );
  firstSpeech.resolve(speech);
  await tick();
  assert.equal(statuses.at(-1), 'Speaking');
  assert.equal(
    audio.length,
    2,
    'the next buffer is scheduled before the first ends'
  );
  assert.equal(
    audio[1].startTime,
    audio[0].startTime + audio[0].buffer.duration
  );
  assert.deepEqual(captions.at(-1), [first, second]);
  call.reply(`${first} ${second} ${third} `, false);
  await tick();
  assert.equal(
    audio.length,
    2,
    'a new sentence must not overfill the lookahead'
  );
  call.mute(true);
  assert.equal(statuses.at(-1), 'Speaking');
  assert.equal(playback(0.12), 0.12);
  assert.ok(levels.at(-1) > 0.7);
  advance(1900);
  assert.deepEqual(captions.at(-1), [first, second]);
  advance(60);
  await tick();
  assert.deepEqual(captions.at(-1), [second, third]);
  assert.equal(audio.length, 3, 'the next source is queued after the handoff');
  assert.equal(
    audio[2].startTime,
    audio[1].startTime + audio[1].buffer.duration
  );

  call.interrupt();
  assert.equal(audio[1].stopped, true);
  assert.equal(audio[2].stopped, true);
  assert.deepEqual(captions.at(-1), ['', '']);
  assert.equal(statuses.at(-1), 'Muted');
  call.reply(
    `${first} ${second} ${third} There will be no fourth sentence.`,
    true
  );
  advance(4000);
  await tick();
  assert.deepEqual(
    requests.slice(1).map(request => request.body.text),
    [first, second, third]
  );
  assert.equal(audio.length, 3);
  assert.deepEqual(captions.at(-1), ['', '']);

  call.mute(false);
  frame(0.08, 12);
  frame(0.001, 100);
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
  await tick();
  const [current, upcoming] = captions.at(-1);
  assert.equal(`${current} ${upcoming}`, `${long}finished.`);
});

test('a short streamed opener can share synthesis with the next sentence', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  const {call, frame, advance, requests} = browser(t);
  await tick();
  frame(0.08, 20);
  frame(0.001, 100);
  await tick();
  call.reply('Sure. The first', false);
  advance(300);
  call.reply(`Sure. ${first}`, true);
  await tick();
  advance(1000);
  assert.deepEqual(
    requests.slice(1).map(request => request.body.text),
    [`Sure. ${first}`]
  );
});

test('Hermes merges speech during delayed transcription and discards the stale result', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  const delayed = Promise.withResolvers();
  let captures = 0;
  const {frame, requests, turns} = browser(t, {
    respond: () =>
      ++captures === 1 ? delayed.promise : {transcript: 'both segments'}
  });
  await tick();
  frame(0.08, 12);
  frame(0.001, 100);
  await tick();
  assert.equal(requests.length, 1);
  assert.deepEqual(turns, []);

  frame(0.12, 12);
  delayed.resolve({transcript: 'stale first segment'});
  await tick();
  assert.deepEqual(
    turns,
    [],
    'the first response must not submit while speech continues'
  );
  frame(0.001, 100);
  await tick();
  assert.equal(requests.length, 2);
  const pcm = pcmFrames(wavFrom(requests[1]));
  const firstFrame = pcm.indexOf(2621);
  assert.ok(
    firstFrame >= 0 && pcm.lastIndexOf(3932) > firstFrame,
    'the replacement recording includes both segments in order'
  );
  assert.deepEqual(turns, [['both segments', {voice_turn: true}]]);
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
