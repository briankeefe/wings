const MAX_CONTEXT = 6000;
const SETTLE_MS = 1500;
const SPEECH_RMS = 0.008;
const QUIET_SAMPLES = 5; // 300 ms of quiet separates playback from a short pause.

function tail(text) {
  return text.slice(-MAX_CONTEXT).replace(/^[\uDC00-\uDFFF]/u, '');
}

function* speakableChunks(text) {
  const encoder = new TextEncoder();
  let index = 0;
  let start = 0;
  let bytes = 0;
  for (const point of text) {
    const size = encoder.encode(point).length;
    if (bytes + size > 500) {
      yield text.slice(start, index);
      bytes = 0;
      start = index;
    }
    bytes += size;
    index += point.length;
  }
  if (index > start) yield text.slice(start);
}

function gatherIce(peer, signal) {
  if (signal.aborted || peer.iceGatheringState === 'complete') return;
  // Like stock Hermes, this non-trickle offer waits briefly for host candidates.
  return new Promise(resolve => {
    const timer = setTimeout(done, 400);
    function done() {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', check);
      signal.removeEventListener('abort', done);
      resolve();
    }
    function check() {
      if (peer.iceGatheringState === 'complete') done();
    }
    peer.addEventListener('icegatheringstatechange', check);
    signal.addEventListener('abort', done, {once: true});
  });
}

// The proxy pins subscription auth. This implements only its Codex frameless_bidi protocol,
// not the similarly named session.commentary.append used with metered OpenAI API keys.
export function startLiveVoice({
  context,
  speaker,
  microphone,
  post,
  status,
  caption,
  onTurn,
  fail,
  signal,
  muted
}) {
  const outputGain = context.createGain();
  speaker.connect(outputGain);
  outputGain.connect(context.destination);
  const peer = new RTCPeerConnection();
  let channel;
  try {
    channel = peer.createDataChannel('oai-events');
  } catch (error) {
    peer.close();
    throw error;
  }
  const seen = new Set();
  const queued = [];
  let remote, shutdownTimer, settleTimer, disconnectTimer;
  let closed = false;
  let started = false;
  let active = null;
  let incoming = null;
  let sequence = 0;
  let history = '';
  let input = '';
  let inputAt = 0;
  let lastRequest = '';
  let lastDispatchAt = 0;
  let lastSpeaker = '';
  let userCaption = '';
  let output = '';
  let assistantDone = false;
  let speaking = false;
  let silenced = false;
  let quiet = 0;
  const connectTimer = setTimeout(
    () => fail(new Error('GPT-Live did not connect.')),
    60000
  );

  function updateStatus() {
    status(
      speaking
        ? 'Speaking'
        : muted
          ? 'Muted'
          : !started
            ? 'Connecting'
            : active
              ? 'Thinking'
              : 'Listening'
    );
  }

  function stopSpeaking() {
    if (!speaking) return;
    speaking = false;
    updateStatus();
    caption(userCaption);
  }

  function sampleSpeaker(rms) {
    if (!remote) return;
    if (rms >= SPEECH_RMS) {
      quiet = 0;
      if (!silenced && !speaking) {
        speaking = true;
        userCaption = '';
        updateStatus();
      }
    } else if (quiet < QUIET_SAMPLES && ++quiet === QUIET_SAMPLES) {
      stopSpeaking();
      if (assistantDone) {
        output = '';
        silenced = false;
        outputGain.gain.value = 1;
      }
    }
    if (speaking) caption(output.trim());
  }

  function readOutput(text) {
    // ponytail: Realtime transcript deltas have no playback timestamps; show the
    // latest phrase only over audible media. Use timestamps if the wire adds them.
    output = (output + text)
      .slice(-240)
      .replace(/^[\uDC00-\uDFFF]|^[\s\S]*[.!?…]["'”’)\]]*\s+(?=\S)/u, '');
  }

  function send(frame) {
    if (channel.readyState !== 'open')
      throw new Error('The GPT-Live connection closed.');
    channel.send(JSON.stringify({...frame, event_id: `wings_${++sequence}`}));
  }

  function remember(speaker, text) {
    // The transcript events contain deltas, including their own leading spaces.
    history = tail(
      history + (lastSpeaker === speaker ? '' : `\n${speaker}: `) + text
    );
    lastSpeaker = speaker;
  }

  function dispatch() {
    if (signal.aborted || active || !queued.length) return;
    active = queued.shift();
    updateStatus();
    if (!signal.aborted)
      onTurn(active.text, {
        surface: 'voice-live',
        voice_context: active.context
      });
  }

  function settle() {
    settleTimer = null;
    if (signal.aborted || muted || !incoming) return;
    const {id, fallback} = incoming;
    const text = input.trim() || fallback;
    // Two client delegate IDs for one unfinished utterance are coalesced. Ignore a late,
    // text-only repeat if the user has not actually spoken again.
    const repeated =
      !input.trim() &&
      text === lastRequest &&
      Date.now() - lastDispatchAt < 3000;
    input = '';
    incoming = null;
    if (!text || repeated) return;
    lastRequest = text;
    lastDispatchAt = Date.now();
    if (queued.length === 8) {
      fail(new Error('Too many GPT-Live requests are waiting for Hermes.'));
      return;
    }
    lastSpeaker = '';
    remember('User', text);
    queued.push({id, text, context: history.trim()});
    dispatch();
  }

  function armSettle() {
    if (!incoming) return;
    clearTimeout(settleTimer);
    const deadline = Math.min(
      incoming.since + 8000,
      Math.max(inputAt, incoming.since) + SETTLE_MS
    );
    settleTimer = setTimeout(settle, Math.max(0, deadline - Date.now()));
  }

  function readInput(text, done) {
    if (muted || typeof text !== 'string' || !(done ? text.trim() : text))
      return;
    const now = Date.now();
    if (
      done &&
      !incoming &&
      !input &&
      text.trim() === lastRequest &&
      now - lastDispatchAt < 3000
    )
      return;
    if (!incoming && input && now - inputAt > SETTLE_MS) {
      lastSpeaker = '';
      remember('User', input.trim());
      input = '';
    }
    input = tail(done ? text : input + text);
    inputAt = now;
    userCaption = input.trim();
    if (!speaking) caption(userCaption);
    armSettle();
  }

  function readEvent({data}) {
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'session.closed') {
      const alreadyEnded = signal.aborted || closed;
      dispose();
      if (!alreadyEnded) fail(new Error('The GPT-Live session ended.'));
      return;
    }
    if (signal.aborted || closed) return;
    try {
      switch (event.type) {
        case 'session.started':
        case 'session.updated':
          started = true;
          clearTimeout(connectTimer);
          updateStatus();
          break;
        case 'input_transcript.added':
          readInput(event.item?.text, false);
          break;
        case 'turn.done':
          if (event.turn?.role === 'user')
            readInput(event.turn.transcript, true);
          else if (event.turn?.role === 'assistant') {
            lastSpeaker = '';
            if (!output && typeof event.turn.transcript === 'string')
              readOutput(event.turn.transcript);
            assistantDone = true;
            quiet = 0; // Control messages can precede the buffered RTP tail.
          }
          break;
        case 'output_transcript.added':
          if (typeof event.item?.text === 'string') {
            remember('Assistant', event.item.text);
            assistantDone = false;
            readOutput(event.item.text);
          }
          break;
        case 'delegation.created': {
          const item = event.item;
          if (
            muted ||
            item?.type !== 'delegation' ||
            item.target !== 'client' ||
            typeof item.id !== 'string' ||
            !item.id ||
            seen.has(item.id)
          )
            return;
          seen.add(item.id);
          if (seen.size > 128) seen.delete(seen.values().next().value);
          const fallback = Array.isArray(item.content)
            ? tail(
                item.content
                  .map(part =>
                    part?.type === 'input_text' && typeof part.text === 'string'
                      ? part.text
                      : ''
                  )
                  .join('')
              ).trim()
            : '';
          incoming = {
            id: item.id,
            fallback,
            since: incoming?.since ?? Date.now()
          };
          armSettle();
          break;
        }
        case 'error':
          if (event.error?.code !== 'context_injection_incomplete') {
            fail(
              new Error(
                typeof event.error?.message === 'string' && event.error.message
                  ? event.error.message
                  : 'GPT-Live returned an error.'
              )
            );
          }
          break;
      }
    } catch (error) {
      fail(error);
    }
  }

  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(shutdownTimer);
    channel.close();
    peer.close();
  }

  function close() {
    clearTimeout(connectTimer);
    clearTimeout(disconnectTimer);
    clearTimeout(settleTimer);
    queued.length = 0;
    active = incoming = null;
    input = history = lastRequest = '';
    remote?.disconnect();
    remote = null;
    outputGain.disconnect();
    if (closed || channel.readyState !== 'open') {
      dispose();
      return;
    }
    try {
      send({type: 'session.close'});
      // Give the control frame a chance to be delivered; all local media already stopped.
      shutdownTimer = setTimeout(dispose, 1000);
    } catch {
      dispose();
    }
  }

  channel.addEventListener('message', readEvent);
  channel.addEventListener('open', () => {
    if (signal.aborted || !muted) return;
    try {
      send({type: 'input_audio.pause'});
    } catch (error) {
      fail(error);
    }
  });
  channel.addEventListener('close', () => {
    if (!signal.aborted && !closed)
      fail(new Error('The GPT-Live connection closed.'));
    dispose();
  });
  channel.addEventListener('error', () =>
    fail(new Error('The GPT-Live connection failed.'))
  );
  peer.addEventListener('connectionstatechange', () => {
    if (signal.aborted) return;
    clearTimeout(disconnectTimer);
    if (
      peer.connectionState === 'failed' ||
      peer.connectionState === 'closed'
    ) {
      fail(new Error('The GPT-Live connection failed.'));
    } else if (peer.connectionState === 'disconnected') {
      disconnectTimer = setTimeout(
        () => fail(new Error('The GPT-Live connection was lost.')),
        3000
      );
    }
  });
  peer.addEventListener('track', ({track}) => {
    if (signal.aborted || track.kind !== 'audio') return;
    try {
      remote?.disconnect();
      remote = context.createMediaStreamSource(new MediaStream([track]));
      remote.connect(speaker);
    } catch (error) {
      fail(error);
    }
  });

  async function negotiate() {
    for (const track of microphone.getAudioTracks())
      peer.addTrack(track, microphone);
    const offer = await peer.createOffer();
    if (signal.aborted) return;
    await peer.setLocalDescription(offer);
    await gatherIce(peer, signal);
    if (signal.aborted) return;
    const sdp = peer.localDescription?.sdp;
    if (!sdp) throw new Error('GPT-Live could not create a WebRTC offer.');
    const answer = await post('voice-live/session', {sdp});
    if (signal.aborted) return;
    if (typeof answer.sdp !== 'string' || !answer.sdp.trim())
      throw new Error('GPT-Live returned no WebRTC answer.');
    await peer.setRemoteDescription({type: 'answer', sdp: answer.sdp});
  }

  void negotiate().catch(fail);
  return {
    close,
    sampleSpeaker,
    interrupt() {
      if (silenced || (!speaking && !output)) return;
      // FramelessBidi has no verified cancel event. Keep sampling before this
      // gate so the old audio cannot leak out when its turn.done arrives early.
      silenced = true;
      outputGain.gain.value = 0;
      stopSpeaking();
    },
    mute(value) {
      muted = value;
      if (muted) {
        clearTimeout(settleTimer);
        incoming = null;
        input = '';
      }
      try {
        if (channel.readyState === 'open')
          send({type: muted ? 'input_audio.pause' : 'input_audio.resume'});
        updateStatus();
      } catch (error) {
        fail(error);
      }
    },
    reply(text, done) {
      if (!active || !done) return;
      try {
        // Send a single logical reading when Hermes finishes: the voice can drop newer
        // appends once it starts reading, so don't dribble cumulative tokens onto the wire.
        for (const piece of speakableChunks(text.trim())) {
          send({
            type: 'delegation.context.append',
            delegation_item_id: active.id,
            channel: 'speakable',
            content: [{type: 'input_text', text: piece}]
          });
        }
        active = null;
        dispatch();
        updateStatus();
      } catch (error) {
        fail(error);
      }
    }
  };
}
