const PCM_RATE = 16000;
const FRAME_MS = 20;
const FRAME_SAMPLES = (PCM_RATE * FRAME_MS) / 1000;
const PREROLL_FRAMES = 12;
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
  let recording = null;
  let pending = null;
  let transcribing = null;
  let turn = null;
  let reading = null;

  function updateStatus() {
    status(
      reading?.source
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
    if (old?.source) {
      old.source.stop();
      caption('');
    }
  }

  async function transcribe() {
    if (!pending || turn || transcribing || muted || signal.aborted) return;
    const frames = pending;
    const capture = new AbortController();
    pending = null;
    transcribing = capture;
    updateStatus();
    try {
      const data = await post(
        'transcribe',
        {data_url: wavDataUrl(frames)},
        capture.signal
      );
      if (signal.aborted || capture.signal.aborted) return;
      if (typeof data.transcript !== 'string')
        throw new Error('Hermes returned no voice transcript.');
      const text = data.transcript.trim();
      if (text) turn = {offset: 0, quiet: false};
      transcribing = null;
      updateStatus();
      if (text) {
        caption(text);
        if (!signal.aborted) onTurn(text, {voice_turn: true});
      }
    } catch (error) {
      if (!capture.signal.aborted) fail(error);
    } finally {
      if (transcribing === capture) transcribing = null;
    }
  }

  function frame({rms, samples}) {
    if (muted || transcribing || pending) return;
    if (!recording) {
      preroll.push(samples);
      if (preroll.length > PREROLL_FRAMES) preroll.shift();
      const loud = rms >= Math.max(reading ? 0.026 : 0.012, floor * 3);
      onset = loud ? onset + 1 : 0;
      if (!loud && !reading) floor += (Math.min(rms, 0.02) - floor) * 0.05;
      if (onset < 4) return;
      const interruptedReading = Boolean(reading);
      stopReading();
      recording = {
        frames: preroll,
        voiced: onset,
        quiet: 0,
        interruptedReading
      };
      preroll = [];
      onset = 0;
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
    if (recording.quiet < 32 && recording.frames.length < MAX_FRAMES) return;
    // Preserve a short tail, but don't ship a long quiet suffix or a click/cough.
    if (recording.voiced >= (recording.interruptedReading ? 10 : 8)) {
      const {frames, quiet} = recording;
      frames.length -= Math.max(0, quiet - 8);
      pending = frames;
    }
    recording = null;
    updateStatus();
    void transcribe();
  }

  async function play(batch) {
    const cancel = batch.abort.signal;
    try {
      while (!signal.aborted && !cancel.aborted && batch.queue.length) {
        const text = batch.queue.shift();
        const {data_url: url} = await post('speak', {text}, cancel);
        if (signal.aborted || cancel.aborted) return;
        const encoded =
          typeof url === 'string' && /^data:audio\/[\w.+-]+;base64,/i.exec(url);
        if (!encoded) throw new Error('Hermes returned invalid speech audio.');
        const bytes = Uint8Array.from(
          atob(url.slice(encoded[0].length)),
          char => char.charCodeAt(0)
        );
        const audio = await context.decodeAudioData(bytes.buffer);
        if (signal.aborted || cancel.aborted) return;
        const source = context.createBufferSource();
        source.buffer = audio;
        source.connect(speaker);
        try {
          await new Promise(resolve => {
            source.onended = resolve;
            source.start();
            batch.source = source;
            batch.current = text;
            updateStatus();
            if (reading === batch) caption(text, batch.queue[0]);
          });
        } finally {
          batch.source = null;
          source.disconnect();
          if (reading === batch) {
            caption('');
            updateStatus();
          }
        }
      }
    } catch (error) {
      if (!cancel.aborted) fail(error);
    } finally {
      if (reading === batch) {
        reading = null;
        updateStatus();
      }
    }
  }

  function reply(text, done) {
    if (!turn) return;
    if (!turn.quiet) {
      let batch = reading;
      while (turn.offset < text.length) {
        SPEECH_CHUNK.lastIndex = turn.offset;
        const chunk =
          SPEECH_CHUNK.exec(text)?.[0] ?? (done ? text.slice(turn.offset) : '');
        if (!chunk) break;
        turn.offset += chunk.length;
        const spoken = chunk.trim();
        if (spoken) {
          batch ??= {abort: new AbortController(), queue: []};
          batch.queue.push(spoken);
        }
      }
      if (batch && batch !== reading) {
        reading = batch;
        void play(batch);
      } else if (batch?.source) {
        caption(batch.current, batch.queue[0]);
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
        transcribing?.abort();
        transcribing = recording = pending = null;
        preroll = [];
        onset = 0;
      }
      updateStatus();
    },
    close() {
      stopReading();
      transcribing?.abort();
      transcribing = recording = pending = turn = null;
      preroll = [];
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
    const response = await fetch(`/api/audio/${path}`, {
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
        throw new Error('GPT-Live couldn’t connect. Try Hermes Voice instead.');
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
    // Both calls start in the tap's user activation, before any network or module await.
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
