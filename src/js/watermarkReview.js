import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import '../css/watermarkReview.css';
import {
  entries,
  currentScanId,
  highResThumbs,
  removeCaptionsForPaths,
  removeBookmarksForPaths,
  imageCountEl,
  emptyState,
} from './state.js';
import {
  removeEntriesByPaths,
  refreshVisibleBookmarkStyles,
  notifyBookmarkListeners,
} from './grid.js';

let modalEl = null;
let counterEl = null;
let filenameEl = null;
let stageEl = null;
let imgEl = null;
let boxesEl = null;
let origBadgeEl = null;
let prevBtn = null;
let nextBtn = null;
let keepBtn = null;
let discardBtn = null;
let flagBtn = null;
let deleteBtn = null;
let statsEl = null;

let queue = []; // [{ path, draftPath, boxes, width, height }]
let currentIdx = 0;
let hovered = false;
let showingOriginal = false;
let busy = false;
let stats = { kept: 0, discarded: 0, flagged: 0, deleted: 0 };
let activeCallbacks = null;
let boundKeyDown = null;
let boundKeyUp = null;
let boundResize = null;

function fileNameFromPath(p) {
  const s = String(p || '').replace(/[/\\]+$/, '');
  const m = s.match(/[^/\\]+$/);
  return m ? m[0] : s;
}

function ensureModalDom() {
  if (modalEl && modalEl.isConnected) return;

  modalEl = document.createElement('div');
  modalEl.id = 'watermark-review-modal';
  modalEl.className = 'wm-review';
  modalEl.setAttribute('role', 'dialog');
  modalEl.setAttribute('aria-modal', 'true');
  modalEl.setAttribute('aria-label', 'Watermark Clean Review');
  modalEl.tabIndex = -1;
  modalEl.hidden = true;

  modalEl.innerHTML = `
    <div class="wm-review-topbar">
      <span class="wm-review-counter" id="wm-rev-counter"></span>
      <span class="wm-review-filename" id="wm-rev-filename"></span>
      <span class="wm-review-sep" aria-hidden="true"></span>
      <span class="wm-review-hint">Hover for box · Hold click/Space for original · Scroll to browse</span>
      <button type="button" class="wm-review-close" id="wm-rev-close" aria-label="Close review">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>

    <button type="button" class="wm-review-nav wm-review-nav--prev" id="wm-rev-prev" aria-label="Previous image">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
    </button>

    <div class="wm-review-stage" id="wm-rev-stage">
      <img class="wm-review-img" id="wm-rev-img" alt="">
      <div class="wm-review-boxes" id="wm-rev-boxes" hidden></div>
      <span class="wm-review-orig-badge" id="wm-rev-orig-badge" hidden>Original</span>
    </div>

    <button type="button" class="wm-review-nav wm-review-nav--next" id="wm-rev-next" aria-label="Next image">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
    </button>

    <div class="wm-review-actions">
      <button type="button" class="wm-review-btn wm-review-btn--keep" id="wm-rev-keep">
        <span>Keep</span><kbd>S</kbd>
      </button>
      <button type="button" class="wm-review-btn wm-review-btn--discard" id="wm-rev-discard">
        <span>Discard</span><kbd>D</kbd>
      </button>
      <button type="button" class="wm-review-btn wm-review-btn--flag" id="wm-rev-flag">
        <span>Flag</span><kbd>F</kbd>
      </button>
      <button type="button" class="wm-review-btn wm-review-btn--delete" id="wm-rev-delete">
        <span>Delete</span><kbd>X</kbd>
      </button>
      <span class="wm-review-stats" id="wm-rev-stats"></span>
    </div>
  `;

  document.body.appendChild(modalEl);

  counterEl = modalEl.querySelector('#wm-rev-counter');
  filenameEl = modalEl.querySelector('#wm-rev-filename');
  stageEl = modalEl.querySelector('#wm-rev-stage');
  imgEl = modalEl.querySelector('#wm-rev-img');
  boxesEl = modalEl.querySelector('#wm-rev-boxes');
  origBadgeEl = modalEl.querySelector('#wm-rev-orig-badge');
  prevBtn = modalEl.querySelector('#wm-rev-prev');
  nextBtn = modalEl.querySelector('#wm-rev-next');
  keepBtn = modalEl.querySelector('#wm-rev-keep');
  discardBtn = modalEl.querySelector('#wm-rev-discard');
  flagBtn = modalEl.querySelector('#wm-rev-flag');
  deleteBtn = modalEl.querySelector('#wm-rev-delete');
  statsEl = modalEl.querySelector('#wm-rev-stats');

  modalEl.querySelector('#wm-rev-close')?.addEventListener('click', () => {
    void closeWatermarkReview();
  });

  prevBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepIndex(-1);
  });
  nextBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepIndex(1);
  });

  keepBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleKeep();
  });
  discardBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleDiscard();
  });
  flagBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleFlag();
  });
  deleteBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleDelete();
  });

  // Hover directly over the image shows the blue watermark bounding boxes
  stageEl?.addEventListener('pointerenter', () => {
    hovered = true;
    renderBoxes();
  });
  stageEl?.addEventListener('pointerleave', () => {
    hovered = false;
    if (showingOriginal) {
      showingOriginal = false;
      syncImageSrc();
    }
    renderBoxes();
  });

  // Hold mouse-down on the image to peek at the untouched original
  stageEl?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    showingOriginal = true;
    syncImageSrc();
    window.addEventListener('pointerup', () => {
      if (!showingOriginal) return;
      showingOriginal = false;
      syncImageSrc();
    }, { once: true });
  });

  imgEl?.addEventListener('load', () => {
    renderBoxes();
  });

  // Mouse scroll wheel cycles through images in review queue
  modalEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (busy || queue.length <= 1) return;
    if (e.deltaY > 0) stepIndex(1);
    else if (e.deltaY < 0) stepIndex(-1);
  }, { passive: false });
}

function isOpen() {
  return Boolean(modalEl && !modalEl.hidden);
}

function setButtonsDisabled(disabled) {
  if (keepBtn) keepBtn.disabled = disabled;
  if (discardBtn) discardBtn.disabled = disabled;
  if (flagBtn) flagBtn.disabled = disabled;
  if (deleteBtn) deleteBtn.disabled = disabled;
  if (prevBtn) prevBtn.disabled = disabled || queue.length <= 1;
  if (nextBtn) nextBtn.disabled = disabled || queue.length <= 1;
}

function syncImageSrc() {
  const item = queue[currentIdx];
  if (!item || !imgEl) return;
  const target = showingOriginal ? item.path : item.draftPath;
  imgEl.src = convertFileSrc(target);
  if (origBadgeEl) origBadgeEl.hidden = !showingOriginal;
}

function renderBoxes() {
  if (!boxesEl || !imgEl) return;
  boxesEl.replaceChildren();
  const item = queue[currentIdx];
  if (!hovered || !item || !Array.isArray(item.boxes) || item.boxes.length === 0) {
    boxesEl.hidden = true;
    return;
  }
  const rect = imgEl.getBoundingClientRect();
  const natW = imgEl.naturalWidth || item.width;
  const natH = imgEl.naturalHeight || item.height;
  if (!rect.width || !rect.height || !natW || !natH) {
    boxesEl.hidden = true;
    return;
  }

  const sx = rect.width / natW;
  const sy = rect.height / natH;
  for (const b of item.boxes) {
    if (!Array.isArray(b) || b.length < 4) continue;
    const el = document.createElement('div');
    el.className = 'wm-review-box';
    el.style.left = `${b[0] * sx}px`;
    el.style.top = `${b[1] * sy}px`;
    el.style.width = `${Math.max(4, (b[2] - b[0]) * sx)}px`;
    el.style.height = `${Math.max(4, (b[3] - b[1]) * sy)}px`;
    boxesEl.appendChild(el);
  }
  boxesEl.hidden = false;
}

function renderCurrent() {
  if (queue.length === 0) {
    void closeWatermarkReview();
    return;
  }
  if (currentIdx < 0) currentIdx = 0;
  if (currentIdx >= queue.length) currentIdx = queue.length - 1;

  const item = queue[currentIdx];
  showingOriginal = false;
  if (counterEl) counterEl.textContent = `${currentIdx + 1} / ${queue.length}`;
  if (filenameEl) filenameEl.textContent = fileNameFromPath(item.path);
  if (statsEl) {
    const parts = [];
    if (stats.kept) parts.push(`${stats.kept} kept`);
    if (stats.discarded) parts.push(`${stats.discarded} discarded`);
    if (stats.flagged) parts.push(`${stats.flagged} flagged`);
    if (stats.deleted) parts.push(`${stats.deleted} deleted`);
    statsEl.textContent = parts.join(' · ');
  }
  if (boxesEl) {
    boxesEl.replaceChildren();
    boxesEl.hidden = true;
  }
  setButtonsDisabled(busy);
  syncImageSrc();
  if (imgEl?.complete && imgEl.naturalWidth > 0) {
    renderBoxes();
  }
}

function stepIndex(delta) {
  if (busy || queue.length <= 1) return;
  currentIdx = (currentIdx + delta + queue.length) % queue.length;
  renderCurrent();
}

function advanceAfterAction() {
  queue.splice(currentIdx, 1);
  if (currentIdx >= queue.length) currentIdx = Math.max(0, queue.length - 1);
  renderCurrent();
}

async function handleKeep() {
  if (busy || !queue[currentIdx]) return;
  const item = queue[currentIdx];
  busy = true;
  setButtonsDisabled(true);
  try {
    const saved = await invoke('save_inpaint_draft', { path: item.path });
    if (saved) {
      stats.kept += 1;
      activeCallbacks?.onResolved?.(item.path, 'kept');
      window.dispatchEvent(new CustomEvent('image-edited-externally', { detail: { path: item.path } }));
      const idx = entries.findIndex((e) => e.path === item.path);
      if (idx >= 0) {
        invoke('rethumb', {
          scanId: currentScanId,
          items: [{ index: idx, path: item.path }],
          highRes: highResThumbs,
        }).catch(() => {});
      }
      advanceAfterAction();
    }
  } catch (err) {
    console.error('Review Keep failed:', err);
  } finally {
    busy = false;
    if (isOpen()) setButtonsDisabled(false);
  }
}

async function handleDiscard() {
  if (busy || !queue[currentIdx]) return;
  const item = queue[currentIdx];
  busy = true;
  setButtonsDisabled(true);
  try {
    await invoke('discard_inpaint_draft', { path: item.path });
    stats.discarded += 1;
    activeCallbacks?.onResolved?.(item.path, 'discarded');
    advanceAfterAction();
  } catch (err) {
    console.error('Review Discard failed:', err);
  } finally {
    busy = false;
    if (isOpen()) setButtonsDisabled(false);
  }
}

async function handleFlag() {
  if (busy || !queue[currentIdx]) return;
  const item = queue[currentIdx];
  busy = true;
  setButtonsDisabled(true);
  try {
    await invoke('discard_inpaint_draft', { path: item.path });
    stats.flagged += 1;
    activeCallbacks?.onResolved?.(item.path, 'flagged');
    advanceAfterAction();
  } catch (err) {
    console.error('Review Flag failed:', err);
  } finally {
    busy = false;
    if (isOpen()) setButtonsDisabled(false);
  }
}

async function handleDelete() {
  if (busy || !queue[currentIdx]) return;
  const item = queue[currentIdx];
  busy = true;
  setButtonsDisabled(true);
  try {
    const result = await invoke('delete_files', { paths: [item.path] });
    const failed = Array.isArray(result?.failed) ? result.failed : [];
    if (failed.length > 0) {
      console.error('Review Delete failed:', failed[0]);
      return;
    }
    await invoke('discard_inpaint_draft', { path: item.path }).catch(() => {});
    removeCaptionsForPaths([item.path]);
    removeBookmarksForPaths([item.path]);
    removeEntriesByPaths([item.path]);
    refreshVisibleBookmarkStyles();
    notifyBookmarkListeners();
    if (imageCountEl) {
      if (entries.length > 0) {
        imageCountEl.textContent = `${entries.length} images`;
      } else {
        imageCountEl.textContent = '';
        imageCountEl.classList.remove('visible');
        if (emptyState) {
          emptyState.classList.remove('hidden');
          const emptyText = emptyState.querySelector('.empty-state-text');
          if (emptyText) emptyText.textContent = 'No images found in this folder';
        }
      }
    }
    stats.deleted += 1;
    activeCallbacks?.onResolved?.(item.path, 'deleted');
    advanceAfterAction();
  } catch (err) {
    console.error('Review Delete failed:', err);
  } finally {
    busy = false;
    if (isOpen()) setButtonsDisabled(false);
  }
}

export async function closeWatermarkReview() {
  if (!isOpen()) return;
  // Clean up any remaining unreviewed temp drafts safely (originals stay untouched!)
  const remaining = queue.map((item) => item.path);
  for (const p of remaining) {
    invoke('discard_inpaint_draft', { path: p }).catch(() => {});
  }
  queue = [];
  hovered = false;
  showingOriginal = false;
  modalEl.hidden = true;
  document.body.style.overflow = '';
  if (imgEl) imgEl.removeAttribute('src');
  if (boxesEl) boxesEl.replaceChildren();
  if (boundKeyDown) {
    document.removeEventListener('keydown', boundKeyDown, true);
    boundKeyDown = null;
  }
  if (boundKeyUp) {
    document.removeEventListener('keyup', boundKeyUp, true);
    boundKeyUp = null;
  }
  if (boundResize) {
    window.removeEventListener('resize', boundResize);
    boundResize = null;
  }
  activeCallbacks?.onClose?.({ ...stats, remaining: remaining.length });
  activeCallbacks = null;
}

export function openWatermarkReview(items, callbacks = {}) {
  if (!Array.isArray(items) || items.length === 0) return;
  ensureModalDom();
  queue = items.map((item) => ({ ...item }));
  currentIdx = 0;
  hovered = false;
  showingOriginal = false;
  busy = false;
  stats = { kept: 0, discarded: 0, flagged: 0, deleted: 0 };
  activeCallbacks = callbacks;

  modalEl.hidden = false;
  document.body.style.overflow = 'hidden';
  renderCurrent();
  modalEl.focus({ preventScroll: true });

  boundKeyDown = (e) => {
    if (!isOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      void closeWatermarkReview();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      stepIndex(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      stepIndex(1);
    } else if (e.key === 's' || e.key === 'S' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void handleKeep();
    } else if (e.key === 'd' || e.key === 'D') {
      e.preventDefault();
      e.stopPropagation();
      void handleDiscard();
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      e.stopPropagation();
      void handleFlag();
    } else if (e.key === 'x' || e.key === 'X' || e.key === 'Delete') {
      e.preventDefault();
      e.stopPropagation();
      void handleDelete();
    } else if (e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (!showingOriginal) {
        showingOriginal = true;
        syncImageSrc();
      }
    }
  };
  document.addEventListener('keydown', boundKeyDown, true);

  boundKeyUp = (e) => {
    if (!isOpen()) return;
    if (e.key === ' ' && showingOriginal) {
      e.preventDefault();
      showingOriginal = false;
      syncImageSrc();
    }
  };
  document.addEventListener('keyup', boundKeyUp, true);

  boundResize = () => {
    if (isOpen()) renderBoxes();
  };
  window.addEventListener('resize', boundResize);
}
