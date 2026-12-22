const WIDTH = 420;
const HEIGHT = 253;
const MID = 127;
const FRAME_MS = 40;
const STEP = 2;
const POINTS = WIDTH / STEP + 1;
const envelope = new Float32Array(POINTS);
const wave = new Float32Array(POINTS);
for (let j = 0; j < POINTS; j++) {
  const u = (j * STEP) / WIDTH;
  envelope[j] = Math.sin(u * Math.PI) ** 1.85;
  wave[j] = (u - 0.5) * 9.1;
}

const layers = [30, 20, 20].map((count, k) =>
  Array.from({length: count}, (_, i) => {
    const f = i / (count - 1);
    const p = f - 0.5;
    return {
      p,
      sin: Math.sin(p * 1.64),
      cos: Math.cos(p * 1.64),
      alpha:
        k === 0
          ? 0.12 + 0.44 * f * f
          : k === 1
            ? 0.12 + 0.32 * (1 - f)
            : 0.1 + 0.2 * f,
      width: k === 0 && i === count - 1 ? 1.65 : 0.82
    };
  })
);

function ribbonSize(status, level, phase) {
  switch (status) {
    case 'Speaking':
      return 0.76 + 0.5 * level + 0.1 * Math.sin(phase * 3.2);
    case 'Listening':
      return 0.38 + 0.38 * level + 0.16 * Math.sin(phase * 2.8);
    case 'Thinking':
    case 'Transcribing':
      return 0.18;
    default:
      return 0.22 + 0.06 * Math.sin(phase * 2.8); // Connecting
  }
}

export function voiceWave(canvas) {
  const ctx = canvas.getContext('2d');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const root = document.documentElement;
  const sine = new Float32Array(POINTS);
  const cosine = new Float32Array(POINTS);
  const spread = new Float32Array(POINTS);
  const detail = new Float32Array(POINTS);
  let colors, glow, blend, mutedColor;
  let status = 'Connecting',
    level = 0,
    size = 0.22,
    phase = 0;
  let frame = null,
    lastPaint = null,
    stopped = false;
  const palette = new MutationObserver(readPalette);

  function readPalette() {
    const style = getComputedStyle(canvas);
    const accent =
      style.getPropertyValue('--link').trim() ||
      style.getPropertyValue('--accent').trim();
    const electric = root.dataset.palette === 'electric' || !accent;
    colors = electric
      ? ['#27a2fb', '#0b4bc3', '#137aa2']
      : [
          accent,
          `color-mix(in oklab, ${accent} 70%, #161c34)`,
          `color-mix(in oklab, ${accent} 72%, ${style.getPropertyValue('--text').trim() || '#89919f'})`
        ];
    mutedColor = electric
      ? '#87919f'
      : style.getPropertyValue('--muted').trim() || '#87919f';
    // Additive light preserves the electric glow; ordinary ink stays visible on light palettes.
    blend = style.colorScheme === 'light' ? 'source-over' : 'lighter';
    glow = ctx.createRadialGradient(210, MID, 4, 210, MID, 183);
    glow.addColorStop(0, electric ? '#1995f7' : accent);
    glow.addColorStop(1, electric ? 'rgba(20,115,220,0)' : 'transparent');
    if (frame === null && !document.hidden) drawStatic();
  }

  function draw(shape, time) {
    const muted = status === 'Muted';
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    if (!muted) {
      ctx.globalAlpha = status === 'Speaking' ? 0.17 : 0.07;
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
    }
    ctx.globalCompositeOperation = blend;
    const shift = -0.55 + 0.52 * Math.sin(time * 1.6);
    for (let k = 0; k < layers.length; k++) {
      ctx.strokeStyle = muted ? mutedColor : colors[k];
      if (!muted) {
        // Hoist the phase terms shared by every stroke in the layer.
        const swell = 48 + 13 * Math.cos(time * 1.55 + k);
        for (let j = 0; j < POINTS; j++) {
          const taper = envelope[j] * shape;
          const angle = wave[j] + shift + k * 1.9;
          sine[j] = taper * swell * Math.sin(angle);
          cosine[j] = taper * swell * Math.cos(angle);
          spread[j] = taper * 50 * Math.sin(wave[j] * 1.31 + time * 0.78 + k);
          detail[j] = taper * 10 * Math.cos(2 * wave[j] + time * 1.3 + k);
        }
      }
      for (const stroke of layers[k]) {
        ctx.beginPath();
        if (muted) {
          ctx.moveTo(0, MID + 3 * stroke.p);
          ctx.lineTo(WIDTH, MID + 3 * stroke.p);
        } else {
          ctx.moveTo(0, MID);
          for (let j = 1; j < POINTS; j++) {
            ctx.lineTo(
              j * STEP,
              MID +
                sine[j] * stroke.cos +
                cosine[j] * stroke.sin +
                spread[j] * stroke.p +
                detail[j]
            );
          }
        }
        ctx.globalAlpha = muted ? 0.02 : stroke.alpha;
        ctx.lineWidth = stroke.width;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawStatic() {
    draw(ribbonSize(status, status === 'Speaking' ? 0.48 : 0, 0), 0);
  }

  function tick(now) {
    frame = requestAnimationFrame(tick);
    const elapsed = lastPaint === null ? FRAME_MS : now - lastPaint;
    if (elapsed < FRAME_MS) return;
    lastPaint = now;
    const dt = Math.min(elapsed, 100) / 1000;
    const busy = status === 'Thinking' || status === 'Transcribing';
    phase += dt * (busy ? 0.4 : 1);
    const target = ribbonSize(status, Math.sqrt(level), phase);
    size +=
      (target - size) * (1 - Math.exp(-dt / (target > size ? 0.07 : 0.16)));
    draw(size, phase);
  }

  function cancelFrame() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = lastPaint = null;
  }

  function syncMotion() {
    cancelFrame();
    if (document.hidden) return;
    if (reduce.matches || status === 'Muted') drawStatic();
    else frame = requestAnimationFrame(tick);
  }

  if (ctx) {
    ctx.setTransform(canvas.width / WIDTH, 0, 0, canvas.height / HEIGHT, 0, 0);
    readPalette();
    syncMotion();
    reduce.addEventListener('change', syncMotion);
    document.addEventListener('visibilitychange', syncMotion);
    palette.observe(root, {
      attributes: true,
      attributeFilter: ['data-palette']
    });
  }

  return {
    update(nextStatus, nextLevel) {
      if (stopped || !ctx) return;
      level = Math.max(0, Math.min(1, nextLevel || 0));
      if (nextStatus === status) return;
      status = nextStatus;
      syncMotion();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      cancelFrame();
      palette.disconnect();
      reduce.removeEventListener('change', syncMotion);
      document.removeEventListener('visibilitychange', syncMotion);
    }
  };
}
