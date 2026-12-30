const PCM_RATE = 16000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (PCM_RATE * FRAME_MS) / 1000;
const PREROLL_FRAMES = 26;
const MAX_FRAMES = 60000 / FRAME_MS;
// Start long unpunctuated chunks without waiting for the end of a streamed reply.
const SPEECH_CHUNK =
  /[\s\S]{0,299}?(?:[.!?…]["'”’)\]]*(?=\s)|\n)|(?=[\s\S]{300})[\s\S]{1,300}(?=\s)|[\s\S]{300}/uy;

// The same module is loaded in the audio worklet, where it only registers the mic tap.
if (typeof AudioWorkletProcessor !== 'undefined') {
  registerProcessor(
    'wings-mic',
    class extends AudioWorkletProcessor {
      constructor({processorOptions: {meterOnly}}) {
        super();
        this.meterOnly = meterOnly;
        this.samples = meterOnly ? null : new Int16Array(FRAME_SAMPLES);
        this.used = this.energy = this.phase = this.total = 0;
      }

      process([channels]) {
        const input = channels?.[0];
        if (!input) return true;
        for (const sample of input) {
          // Integrate across input samples before decimating to 16 kHz, even at 44.1 kHz.
          let remaining = PCM_RATE;
          while (remaining > 0) {
            const weight = Math.min(remaining, sampleRate - this.phase);
            this.total += sample * weight;
            this.phase += weight;
            remaining -= weight;
            if (this.phase < sampleRate) continue;
            const value = this.total / sampleRate;
            this.phase = this.total = 0;
            this.energy += value * value;
            if (this.samples) {
              this.samples[this.used] = Math.max(
                -32768,
                Math.min(32767, value * 32768)
              );
            }
            if (++this.used < FRAME_SAMPLES) continue;
            this.port.postMessage(
              {
                samples: this.samples,
                rms: Math.sqrt(this.energy / FRAME_SAMPLES),
                time: currentTime
              },
              this.samples ? [this.samples.buffer] : []
            );
            if (!this.meterOnly) this.samples = new Int16Array(FRAME_SAMPLES);
            this.used = this.energy = 0;
          }
        }
        return true;
      }
    }
  );
}

function wavDataUrl(frames) {
  const size = frames.length * FRAME_SAMPLES * 2;
  const wav = new Uint8Array(44 + size);
  const header = new DataView(wav.buffer);
  wav.set([82, 73, 70, 70], 0); // RIFF
  wav.set([87, 65, 86, 69, 102, 109, 116, 32], 8); // WAVEfmt
  wav.set([100, 97, 116, 97], 36); // data
  header.setUint32(4, 36 + size, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 1, true); // mono
  header.setUint32(24, PCM_RATE, true);
  header.setUint32(28, PCM_RATE * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, size, true);
  let offset = 44;
  for (const frame of frames) {
    for (const sample of frame) {
      header.setInt16(offset, sample, true);
      offset += 2;
    }
  }
  let bytes = '';
  for (let index = 0; index < wav.length; index += 0x8000) {
    bytes += String.fromCharCode(...wav.subarray(index, index + 0x8000));
  }
  return `data:audio/wav;base64,${btoa(bytes)}`;
}

function startChained({
  context,
  speaker,
  post,
  status,
  caption,
  onTurn,
  fail,
  signal
}) {
  speaker.connect(context.destination);
  let muted = false;
  let floor = 0.004;
  let preroll = [];
  let onset = 0;
  let onsetQuiet = 0;
  let lastFrameTime = 0;
  let recording = null;
  let pending = null;
  let transcribing = null;
  let turn = null;
  let reading = null;

  function updateStatus() {
    status(
      reading?.current
        ? 'Speaking'
        : muted
          ? 'Muted'
          : recording
            ? 'Listening'
            : transcribing
              ? 'Transcribing'
              : turn || reading
                ? 'Thinking'
                : 'Listening'
    );
  }

  function stopReading() {
    if (turn) turn.quiet = true;
    const old = reading;
    reading = null;
    old?.abort.abort();
    clearTimeout(old?.opener);
    for (const clip of [old?.current, old?.next]) {
      if (!clip) continue;
      clip.source.stop();
      clip.source.disconnect();
    }
    if (old?.current) caption('');
  }

  function submitTranscript() {
    const capture = transcribing;
    if (!capture || onset || lastFrameTime < capture.readyAt) return;
    transcribing = pending = null;
    if (capture.error) {
      fail(capture.error);
      return;
    }
    const {text} = capture;
    if (text) turn = {offset: 0, quiet: false};
    updateStatus();
    if (text) {
      caption(text);
      if (!signal.aborted) onTurn(text, {voice_turn: true});
    }
  }

  async function transcribe() {
    if (!pending || turn || transcribing || muted || signal.aborted) return;
    const capture = {abort: new AbortController(), readyAt: Infinity};
    transcribing = capture;
    updateStatus();
    try {
      const data = await post(
        'transcribe',
        {data_url: wavDataUrl(pending.frames)},
        capture.abort.signal
      );
      if (typeof data.transcript !== 'string')
        throw new Error('Hermes returned no voice transcript.');
      capture.text = data.transcript.trim();
    } catch (error) {
      capture.error = error;
    }
    if (transcribing !== capture || signal.aborted) return;
    // Let frames already rendered by the worklet resolve any speech onset.
    capture.readyAt = pending.capped ? lastFrameTime : context.currentTime;
    submitTranscript();
  }

  function frame({rms, samples, time}) {
    if (muted) return;
    lastFrameTime = time;
    if (pending?.capped) return;
    if (!recording) {
      preroll.push(samples);
      if (preroll.length > PREROLL_FRAMES) preroll.shift();
      const replying = Boolean(reading || (turn && !turn.quiet));
      const loud = rms >= Math.max(replying ? 0.045 : 0.012, floor * 3);
      if (loud) {
        onset += 1;
        onsetQuiet = 0;
      } else {
        if (onset) {
          onset = replying && ++onsetQuiet < 4 ? Math.max(0, onset - 0.5) : 0;
        }
        if (!replying) floor += (Math.min(rms, 0.02) - floor) * 0.05;
      }
      if (onset < (replying ? 15 : 4)) {
        submitTranscript();
        return;
      }
      // Only a recording stopped by silence can resume. It has room for the preroll.
      const frames = pending?.frames ?? preroll;
      if (pending) frames.push(...preroll);
      recording = {frames, voiced: pending ? 8 : onset, quiet: 0};
      discardPending();
      stopReading();
      updateStatus();
      return;
    }
    recording.frames.push(samples);
    if (rms >= Math.max(0.009, floor * 1.8)) {
      recording.voiced += 1;
      recording.quiet = 0;
    } else {
      recording.quiet += 1;
    }
    const {frames, quiet, voiced} = recording;
    const capped = frames.length === MAX_FRAMES;
    if (quiet < 75 && !capped) return;
    if (voiced >= 8) {
      frames.length -= Math.max(0, quiet - 20);
      pending = {frames, capped};
    }
    recording = null;
    updateStatus();
    void transcribe();
  }

  function discardPending() {
    const capture = transcribing;
    transcribing = pending = null;
    preroll = [];
    onset = onsetQuiet = 0;
    capture?.abort.abort();
  }

  function advanceReading(batch) {
    if (!batch.current && !batch.synthesizing && !batch.queue.length) {
      reading = null;
    } else {
      void play(batch);
    }
    updateStatus();
    if (reading === batch && batch.current) {
      caption(
        batch.current.text,
        batch.next?.text ?? batch.synthesizing ?? batch.queue[0]
      );
    }
  }

  async function play(batch) {
    if (batch.synthesizing || batch.next || !batch.queue.length) return;
    const cancel = batch.abort.signal;
    let text = batch.queue.shift();
    while (text.length < 50 && batch.queue.length) {
      const next = batch.queue[0];
      if (text.length + 1 + next.length <= 300) {
        text += ` ${batch.queue.shift()}`;
      } else {
        // A short opener alone wouldn't cover synthesis of this long clause.
        const split = next.lastIndexOf(' ', Math.floor(next.length / 2));
        if (text.length + 1 + split < 50) break;
        text += ` ${next.slice(0, split)}`;
        batch.queue[0] = next.slice(split + 1).trimStart();
      }
    }
    batch.synthesizing = text;
    try {
      const {data_url: url} = await post('speak', {text}, cancel);
      if (signal.aborted || cancel.aborted) return;
      const encoded =
        typeof url === 'string' && /^data:audio\/[\w.+-]+;base64,/i.exec(url);
      if (!encoded) throw new Error('Hermes returned invalid speech audio.');
      const bytes = Uint8Array.from(atob(url.slice(encoded[0].length)), char =>
        char.charCodeAt(0)
      );
      const audio = await context.decodeAudioData(bytes.buffer);
      if (signal.aborted || cancel.aborted) return;
      const startAt = Math.max(context.currentTime, batch.current?.end ?? 0);
      const source = context.createBufferSource();
      const clip = {source, text, end: startAt + audio.duration};
      source.buffer = audio;
      source.connect(speaker);
      source.onended = () => {
        if (reading !== batch || batch.current !== clip) return;
        source.disconnect();
        batch.current = batch.next;
        batch.next = null;
        if (!batch.current) caption('');
        advanceReading(batch);
      };
      source.start(startAt);
      if (batch.current) batch.next = clip;
      else batch.current = clip;
      batch.synthesizing = null;
      advanceReading(batch);
    } catch (error) {
      if (!cancel.aborted) fail(error);
    }
  }

  function reply(text, done) {
    if (!turn) return;
    if (!turn.quiet) {
      let batch = reading;
      while (turn.offset < text.length) {
        SPEECH_CHUNK.lastIndex = turn.offset;
        const chunk =
          SPEECH_CHUNK.exec(text)?.[0].slice(0, 300) ??
          (done ? text.slice(turn.offset) : '');
        if (!chunk) break;
        turn.offset += chunk.length;
        const spoken = chunk.trim();
        if (spoken) {
          batch ??= {abort: new AbortController(), queue: []};
          batch.queue.push(spoken);
        }
      }
      if (batch) {
        reading = batch;
        // A streamed “Sure.” can finish before the next request even warms up.
        // Give the next clause a brief chance to join it, never delaying a final.
        if (
          !done &&
          !batch.current &&
          !batch.synthesizing &&
          batch.queue.length === 1 &&
          batch.queue[0].length < 40
        ) {
          batch.opener ??= setTimeout(() => advanceReading(batch), 450);
        } else {
          clearTimeout(batch.opener);
          advanceReading(batch);
        }
      }
    }
    if (done) {
      turn = null;
      void transcribe();
    }
    updateStatus();
  }

  return {
    frame,
    reply,
    interrupt() {
      stopReading();
      updateStatus();
    },
    mute(value) {
      muted = value;
      if (muted) {
        recording = null;
        discardPending();
      }
      updateStatus();
    },
    close() {
      stopReading();
      recording = turn = null;
      discardPending();
    }
  };
}

export function startVoice({
  engine,
  onTurn,
  onStatus,
  onLevel,
  onCaption,
  onEnd
}) {
  const lifetime = new AbortController();
  const {signal} = lifetime;
  let context, microphone, micSource, tap, transport;
  let speakerTimer;
  let muted = false;
  let since = 0;
  let lastStatus = '';
  let currentCaption = '';
  let nextCaption = '';
  let meterFrames = 0;
  let meterRms = 0;
  let ready = false;

  function caption(current, upcoming = '') {
    if (
      signal.aborted ||
      (current === currentCaption && upcoming === nextCaption)
    )
      return;
    currentCaption = current;
    nextCaption = upcoming;
    onCaption?.(current, upcoming);
  }

  function status(text) {
    if (signal.aborted || text === lastStatus) return;
    const switchMeter = (text === 'Speaking') !== (lastStatus === 'Speaking');
    lastStatus = text;
    onStatus(text);
    if (switchMeter && !signal.aborted) {
      meterFrames = meterRms = 0;
      onLevel(0);
    }
  }

  function end(message = '') {
    if (signal.aborted) return;
    lifetime.abort();
    clearInterval(speakerTimer);
    stopMic(microphone);
    if (tap) {
      tap.port.onmessage = null;
      tap.port.close();
      tap.disconnect();
    }
    micSource?.disconnect();
    transport?.close();
    void context?.close().catch(() => {});
    queueMicrotask(() => onEnd(message));
  }

  function fail(error) {
    const message =
      error?.name === 'NotAllowedError'
        ? 'Microphone permission was denied.'
        : error?.name === 'NotFoundError'
          ? 'No microphone was found.'
          : error?.name === 'TimeoutError'
            ? 'The voice request timed out.'
            : error?.message || 'Voice connection failed.';
    end(message);
  }

  async function post(path, body, cancel = signal) {
    const {incidentFetch} = await import('./incident-client.js');
    const operation = path === 'voice-live/session' ? 'voice-session' : `voice-${path}`;
    const response = await incidentFetch(operation, `/api/audio/${path}`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
      cache: 'no-store',
      mode: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.any([signal, cancel, AbortSignal.timeout(65000)])
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
      if (response.status === 401)
        throw new Error('Sign in again to use voice.');
      if (path === 'voice-live/session')
        throw new Error('GPT-Live couldn’t connect. Try Wings Voice instead.');
      throw new Error(
        path === 'transcribe'
          ? 'Hermes couldn’t transcribe your speech. Nothing was sent to chat.'
          : 'Hermes couldn’t read the reply aloud. Check the speech provider.'
      );
    }
    return data;
  }

  function stopMic(stream) {
    for (const track of stream?.getTracks() ?? []) track.stop();
  }

  function mute(value) {
    if (signal.aborted || muted === value) return;
    muted = value;
    for (const track of microphone?.getAudioTracks() ?? [])
      track.enabled = !muted;
    since = (context?.currentTime ?? 0) + FRAME_MS / 1000;
    meterFrames = meterRms = 0;
    if (muted && lastStatus !== 'Speaking') onLevel(0);
    if (!ready) status(muted ? 'Muted' : 'Connecting');
    transport?.mute(muted);
  }

  async function connect() {
    const live = engine === 'gpt-live';
    if (!live && engine !== 'hermes') throw new Error('Unknown voice engine.');
    if (live && !globalThis.RTCPeerConnection)
      throw new Error('GPT-Live requires WebRTC.');
    const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!globalThis.navigator?.mediaDevices?.getUserMedia || !Audio) {
      throw new Error(
        'Voice requires microphone access on a secure connection.'
      );
    }
    context = new Audio();
    if (!context.audioWorklet)
      throw new Error('This browser does not support voice capture.');
    // Begin audio setup before any network or module await.
    const resume = context.resume();
    const capture = navigator.mediaDevices
      .getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      })
      .then(stream => {
        if (signal.aborted) stopMic(stream);
        else {
          microphone = stream;
          for (const track of stream.getAudioTracks()) {
            track.enabled = !muted;
            track.addEventListener(
              'ended',
              () => fail(new Error('The microphone disconnected.')),
              {signal}
            );
          }
        }
      });
    status('Connecting');
    await Promise.all([
      resume,
      capture,
      context.audioWorklet.addModule(import.meta.url)
    ]);
    if (signal.aborted) return;
    if (!microphone.getAudioTracks().length)
      throw new Error('No microphone was found.');
    const speaker = context.createAnalyser();
    speaker.fftSize = 512;
    const waveform = new Float32Array(speaker.fftSize);
    const options = {
      context,
      microphone,
      speaker,
      post,
      status,
      caption,
      onTurn,
      fail,
      signal
    };
    if (live) {
      const {startLiveVoice} = await import('./voice-live.js');
      if (signal.aborted) return;
      transport = startLiveVoice({...options, muted});
    } else {
      transport = startChained(options);
    }
    tap = new AudioWorkletNode(context, 'wings-mic', {
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [1],
      processorOptions: {meterOnly: live}
    });
    tap.addEventListener(
      'processorerror',
      () => fail(new Error('Voice capture stopped.')),
      {signal}
    );
    tap.port.onmessage = ({data}) => {
      if (signal.aborted || muted || data.time < since) return;
      if (lastStatus !== 'Speaking') {
        meterRms = Math.max(meterRms, data.rms);
        if (++meterFrames === 3) {
          onLevel(Math.min(1, meterRms * 6));
          meterFrames = meterRms = 0;
        }
      }
      if (!signal.aborted) transport.frame?.(data);
    };
    micSource = context.createMediaStreamSource(microphone);
    micSource.connect(tap);
    tap.connect(context.destination); // Worklet output is silent; the mic is never monitored.
    speakerTimer = setInterval(() => {
      if (lastStatus !== 'Speaking' && !transport.sampleSpeaker) return;
      speaker.getFloatTimeDomainData(waveform);
      let energy = 0;
      for (const sample of waveform) energy += sample * sample;
      const rms = Math.sqrt(energy / waveform.length);
      transport.sampleSpeaker?.(rms);
      if (!signal.aborted && lastStatus === 'Speaking')
        onLevel(Math.min(1, rms * 6));
    }, 60);
    ready = true;
    if (!live) transport.mute(muted);
  }

  void connect().catch(fail);
  return {
    mute,
    end: () => end(),
    interrupt() {
      if (!signal.aborted) transport?.interrupt();
    },
    reply(text, done) {
      if (!signal.aborted) transport?.reply(text, done);
    }
  };
}
