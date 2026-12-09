import { areCaptionsDirty, captionMode } from './state.js';

const CAPTION_REMINDER_INTERVAL_MS = 1 * 60 * 1000;
const CAPTION_REMINDER_DISPLAY_MS = 4000;
const SAVE_GLOW_CHECK_MS = 500;

let el = null;
let hideTimeout = null;
let saveBtn = null;

function show() {
  if (!el) return;
  el.classList.add('visible');
  clearTimeout(hideTimeout);
  hideTimeout = setTimeout(() => el.classList.remove('visible'), CAPTION_REMINDER_DISPLAY_MS);
}

function reminderTick() {
  if (captionMode && areCaptionsDirty()) show();
}

function glowTick() {
  if (!saveBtn) return;
  saveBtn.classList.toggle('captions-unsaved', captionMode && areCaptionsDirty());
}

export function initCaptionReminder() {
  const container = document.getElementById('header-right');
  if (!container) return;
  el = document.createElement('span');
  el.className = 'caption-reminder';
  el.textContent = "Don\u2019t forget to save captions";
  container.appendChild(el);
  saveBtn = document.getElementById('btn-save-captions');
  setInterval(reminderTick, CAPTION_REMINDER_INTERVAL_MS);
  setInterval(glowTick, SAVE_GLOW_CHECK_MS);
}
