/**
 * Thumbnail load indicator: morse dashes along a scanline (matches header progress bar style).
 * Metrics and colors from CSS variables (base.css).
 */
function readThumbPulseConfig() {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  return {
    speed: parseFloat(cs.getPropertyValue('--thumb-pulse-speed')) || 55,
    spawn: parseFloat(cs.getPropertyValue('--thumb-pulse-spawn')) || 0.06,
    fade: parseFloat(cs.getPropertyValue('--thumb-pulse-fade')) || 2,
  };
}

function withAlpha(color, a) {
  if (color.startsWith('#') && color.length === 7) {
    const r = parseInt(color.slice(1, 3), 16);
    const g = parseInt(color.slice(3, 5), 16);
    const b = parseInt(color.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${a})`;
  }
  return color;
}

/**
 * @param {HTMLCanvasElement} canvas
 * @returns {() => void} stop
 */
function startThumbPulseAnimation(canvas) {
  let raf = 0;
  let x = 0;
  let lastTs = 0;
  const DASH_H = 1.5;
  /** @type {{ x: number; age: number; len: number }[]} */
  let dashes = [];

  const tick = (ts) => {
    if (!canvas.isConnected) {
      raf = 0;
      return;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      raf = 0;
      return;
    }

    const rect = canvas.getBoundingClientRect();
    const W = Math.max(1, rect.width);
    const H = Math.max(1, rect.height);
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.max(1, (W * dpr) | 0);
    const ph = Math.max(1, (H * dpr) | 0);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const dt = lastTs ? (ts - lastTs) / 1000 : 0;
    lastTs = ts;

    const { speed, spawn, fade } = readThumbPulseConfig();
    x += speed * dt;
    if (x > W) x = 0;

    const step = Math.max(2, (W * 6) / 80);
    for (let i = 0; i < 4; i += 1) {
      const bx = ((x - i * step) + W) % W;
      if (Math.random() < spawn) {
        dashes.push({
          x: bx,
          age: 0,
          len: Math.floor(Math.random() * 7) + 2,
        });
      }
    }

    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const accent = cs.getPropertyValue('--accent').trim() || '#7363ff';
    const baseLineA = parseFloat(cs.getPropertyValue('--thumb-pulse-baseline-a')) || 0.15;

    const dashY = H / 2 - DASH_H / 2;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W + 1, H + 1);

    dashes = dashes.filter((d) => {
      d.age += dt * fade;
      const a = Math.max(0, 1 - d.age);
      if (a <= 0) return false;
      ctx.fillStyle = withAlpha(accent, a);
      ctx.fillRect(d.x, dashY, d.len, DASH_H);
      return true;
    });

    const mid = H / 2;
    ctx.strokeStyle = withAlpha(accent, baseLineA);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(W, mid);
    ctx.stroke();

    raf = requestAnimationFrame(tick);
  };

  raf = requestAnimationFrame(tick);

  return () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    dashes = [];
  };
}

export function createThumbSpinner() {
  const canvas = document.createElement('canvas');
  canvas.className = 'thumb-pulse-spinner thumb-spinner';
  canvas.setAttribute('aria-hidden', 'true');
  const stop = startThumbPulseAnimation(canvas);
  canvas._stopPulse = stop;
  return canvas;
}
