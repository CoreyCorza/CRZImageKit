/**
 * Header folder-load progress: centered bar + morse dash flicker ahead of the fill.
 * Colors and metrics from CSS variables (base.css).
 */
import { progressBar } from './state.js';

let canvas;
let ctx;
let wCss = 0;
let dpr = 1;
let hCss = 2;
/** @type {(null | { age: number; len: number })[]} */
let morseState = [];
let rafId = 0;
let lastTs = 0;
let progressValue = 0;

function readConfig() {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  return {
    frontier: parseFloat(cs.getPropertyValue('--progress-morse-frontier-w')) || 150,
    spawnRate: parseFloat(cs.getPropertyValue('--progress-morse-spawn-rate')) || 0.05,
    fadeSpeed: parseFloat(cs.getPropertyValue('--progress-morse-fade-speed')) || 2,
  };
}

function readBarHeight() {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  return parseFloat(cs.getPropertyValue('--progress-bar-height')) || 2;
}

function readAccent() {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  return cs.getPropertyValue('--accent').trim() || '#7363ff';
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

function syncSize() {
  if (!canvas || !ctx) return;
  const w = progressBar.clientWidth;
  wCss = Math.max(0, w | 0);
  hCss = readBarHeight();
  dpr = window.devicePixelRatio || 1;
  const pw = Math.max(1, (wCss * dpr) | 0);
  const ph = Math.max(1, (hCss * dpr) | 0);
  canvas.width = pw;
  canvas.height = ph;
  canvas.style.width = wCss ? `${wCss}px` : '100%';
  canvas.style.height = `${hCss}px`;
  morseState = new Array(Math.max(0, wCss + 2)).fill(null);
}

function spawnInRange(x0, x1, spawnRate) {
  const a = Math.max(0, Math.min(x0, x1) | 0);
  const b = Math.min(wCss, Math.max(x0, x1) | 0);
  for (let x = a; x < b; x += 1) {
    if (!morseState[x] && Math.random() < spawnRate) {
      morseState[x] = { age: 0, len: 2 + (Math.random() * 7) | 0 };
    }
  }
}

function tick(now) {
  if (!progressBar.classList.contains('active') || !ctx) {
    rafId = 0;
    return;
  }

  const dt = lastTs ? (now - lastTs) / 1000 : 0;
  lastTs = now;

  const w = wCss;
  if (w < 1) {
    rafId = requestAnimationFrame(tick);
    return;
  }

  const { frontier: F, spawnRate, fadeSpeed } = readConfig();
  const p = Math.max(0, Math.min(100, progressValue)) / 100;
  const xS = 0.5 * w * (1 - p);
  const xE = 0.5 * w * (1 + p);

  for (let i = 0; i < w; i += 1) {
    const s = morseState[i];
    if (!s) continue;
    s.age += dt;
    if (s.age * fadeSpeed > 1) {
      morseState[i] = null;
    }
  }

  spawnInRange(xS - F, xS, spawnRate);
  spawnInRange(xE, xE + F, spawnRate);

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w + 1, hCss + 1);

  const accent = readAccent();
  if (xE - xS > 0.25) {
    ctx.fillStyle = accent;
    ctx.fillRect(xS, 0, xE - xS, hCss);
  }

  for (let i = 0; i < w; i += 1) {
    const s = morseState[i];
    if (!s) continue;
    const alpha = Math.max(0, 1 - s.age * fadeSpeed);
    if (alpha <= 0) continue;
    const len = Math.min(s.len, w - i);
    ctx.fillStyle = withAlpha(accent, alpha);
    ctx.fillRect(i, 0, len, hCss);
  }

  rafId = requestAnimationFrame(tick);
}

export function initMorseProgressBar() {
  if (!progressBar) return;
  canvas = document.createElement('canvas');
  canvas.className = 'progress-bar__canvas';
  canvas.setAttribute('aria-hidden', 'true');
  progressBar.appendChild(canvas);
  ctx = canvas.getContext('2d');
  const ro = new ResizeObserver(() => {
    syncSize();
  });
  ro.observe(progressBar);
  syncSize();
}

export function setMorseProgress(pct) {
  progressValue = Math.max(0, Math.min(100, pct));
}

export function showMorseProgress() {
  setMorseProgress(0);
  progressBar.classList.add('active');
  lastTs = 0;
  if (!rafId) {
    rafId = requestAnimationFrame(tick);
  }
}

export function hideMorseProgress() {
  progressBar.classList.remove('active');
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  lastTs = 0;
  progressValue = 0;
  if (ctx && canvas) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  morseState = new Array(Math.max(0, wCss + 2)).fill(null);
}
