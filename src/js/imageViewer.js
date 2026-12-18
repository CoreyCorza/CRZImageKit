import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import {
  entries, interactionMode, gridContainer, CELL_GAP, currentScanId, highResThumbs,
  thumbDimsByPath, isEditDatasetActive, editDatasetSyncCaptions,
  pinnedPreviewPalette, setPinnedPreviewPalette,
  getCaptionForPath,
} from './state.js';
import {
  columns, cellBlockHeight, visibleCells,
  syncVisibleCaptionInputsFromState,
  mirrorVisibleTripletCaptions,
  commitCaptionEdit,
} from './grid.js';
import { EDIT_DATASET_SLOT_SHORT } from './editDatasetMatching.js';
import { runDeleteForPaths, runDeleteForTriplets } from './contextMenu.js';
import { getDetectedWatermarkBoxes, markWatermarkCleaned } from './watermarkScan.js';

let root;
let img;
let abStage;
let c1Img;
let abMissingEl;
let abBadgeEl;
let abBadgeTextEl;
let abDimsEl;
let abSwapBtn;
let abSwapPrimaryEl;
let abSwapSecondaryEl;
let transformBar = null;
let transformBusy = false;
let healToggleBtn = null;
let healSizeWrap = null;
let healSizeSlider = null;
let healSizeVal = null;
let healAutoCleanBtn = null;
let healUndoBtn = null;
let healSaveBtn = null;
let healStatusEl = null;
let healStatusTextEl = null;
let healSpinnerEl = null;
let healBusyPillEl = null;
let healBusyPillTextEl = null;

// ── Heal brush (Big-LaMa inpaint) state ──
const HEAL_SIZE_KEY = 'crz-imagekit-heal-brush-size';
let healMode = false;
let healBusy = false;
let healBrushSize = 36;
try {
  const savedSize = Number(localStorage.getItem(HEAL_SIZE_KEY));
  if (Number.isFinite(savedSize) && savedSize >= 10 && savedSize <= 120) healBrushSize = savedSize;
} catch { /* ignore */ }
let healLayer = null;
let healCanvas = null;
let healCtx = null;
let healMaskCanvas = null;
let healMaskCtx = null;
let healBoxesLayer = null;
let healCursorEl = null;
let healDrawing = false;
let healResizing = false;
let healResizeOrigin = null;
let healSuppressContextUntil = 0;
let healLastPt = null;
let healHasInk = false;
let healUndoCount = 0;
let healDraftPath = null;
let healDraftWasAutoCleaned = false;
let healStatusTimer = null;
let hoverCleanBoxes = false;
let boundContextMenu = null;
let c2Pane;
let c2Stage;
let c2Img;
let c2MissingEl;
let c2DimsEl;
let currentIndex = -1;
let boundKey = null;
let boundKeyUp = null;
let boundWheel = null;
let counterEl = null;
let abPointerActive = false;
let abKeyActive = false;
let suppressBackdropClose = false;

const AB_SWAP_KEY = 'crz-imagekit-ab-swapped';
let abSwapped = false;
try {
  abSwapped = localStorage.getItem(AB_SWAP_KEY) === '1';
} catch {
  abSwapped = false;
}

// ── Caption editor (right-hand panel) ──
let captionPanel = null;
let captionInput = null;
let captionStatusEl = null;
let captionEditPath = null; // path currently bound to the textarea
let captionDebounce = null;
let captionDirty = false;

function setCaptionStatus(text) {
  if (captionStatusEl) captionStatusEl.textContent = text;
}

/** Persist the in-progress caption (if changed) for the path bound to the box. */
function flushCaption() {
  if (captionDebounce) {
    clearTimeout(captionDebounce);
    captionDebounce = null;
  }
  if (captionEditPath == null || !captionInput || !captionDirty) return;
  captionDirty = false;
  const path = captionEditPath;
  const value = captionInput.value;
  const syncingAll = isEditDatasetActive() && editDatasetSyncCaptions;
  if (!syncingAll && getCaptionForPath(path) === value) return;
  const result = commitCaptionEdit(path, value);
  syncVisibleCaptionInputsFromState();
  setCaptionStatus(result.synced ? `Synced (${result.count})` : 'Saved');
}

/** Load the current image's caption into the box (after flushing the previous). */
function loadCaptionForCurrent() {
  if (!captionInput) return;
  captionDirty = false;
  const entry = entries[currentIndex];
  if (entry?.isTriplet) {
    const targetPath = entry.slots?.target?.path ?? null;
    captionEditPath = targetPath;
    captionInput.dataset.captionPath = targetPath ?? '';
    captionInput.disabled = !targetPath;
    captionInput.placeholder = targetPath ? 'Caption…' : 'Target image missing';
    captionInput.value = targetPath ? getCaptionForPath(targetPath) : '';
  } else {
    captionEditPath = entry?.path ?? null;
    captionInput.dataset.captionPath = captionEditPath ?? '';
    captionInput.disabled = false;
    captionInput.placeholder = 'Caption…';
    captionInput.value = entry ? getCaptionForPath(entry.path) : '';
  }
  setCaptionStatus('');
  window.dispatchEvent(new CustomEvent('image-viewer-caption-changed'));
}

// ── Crop tool state ──
let cropMode = false;
let cropLayer = null;
let cropSel = null;
let cropToolbar = null;
let crop = { l: 0, t: 0, r: 1, b: 1 };
let cropDrag = null;

// Paths edited this session → a version token, so the viewer cache-busts them
// instead of showing the webview's stale (pre-crop) cached bytes.
const editedVersions = new Map();

function viewerSrc(path) {
  const base = convertFileSrc(path);
  const v = editedVersions.get(path);
  return v ? `${base}?t=${v}` : base;
}

function isOpen() {
  return root && !root.hasAttribute('hidden');
}

function scrollGridToIndex(index) {
  if (index < 0 || !gridContainer) return;
  const row = Math.floor(index / columns);
  const stride = cellBlockHeight() + CELL_GAP;
  const cellTop = CELL_GAP + row * stride;
  const cellBot = cellTop + cellBlockHeight();
  const viewTop = gridContainer.scrollTop;
  const viewBot = viewTop + gridContainer.clientHeight;
  if (cellTop < viewTop) {
    gridContainer.scrollTop = cellTop - CELL_GAP;
  } else if (cellBot > viewBot) {
    gridContainer.scrollTop = cellBot - gridContainer.clientHeight + CELL_GAP;
  }
}

function isTripletEntry(entry = entries[currentIndex]) {
  return Boolean(entry?.isTriplet);
}

function renderMissingMarkup(title, subtitle) {
  return `
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/>
      <line x1="12" y1="9" x2="12" y2="13"/>
      <line x1="12" y1="17" x2="12.01" y2="17"/>
    </svg>
    <div class="image-viewer__missing-title">${title}</div>
    <div class="image-viewer__missing-sub">${subtitle}</div>
  `;
}

function getSlotDims(entry, slot, imgEl) {
  const slotPath = entry?.slots?.[slot]?.path;
  if (!slotPath) return null;
  if (imgEl && !imgEl.hidden && imgEl.complete && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
    return { width: imgEl.naturalWidth, height: imgEl.naturalHeight };
  }
  return thumbDimsByPath.get(slotPath) || null;
}

function dimsEqual(a, b) {
  return Boolean(a && b && a.width === b.width && a.height === b.height);
}

function setDimsReadout(el, text, state) {
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('image-viewer__dims--match', state === 'match');
  el.classList.toggle('image-viewer__dims--mismatch', state === 'mismatch');
}

function isShowingControl1() {
  const revealing = abPointerActive || abKeyActive;
  return abSwapped ? !revealing : revealing;
}

function ensureAbSwapButton() {
  if (abSwapBtn && abSwapBtn.isConnected) return;
  abSwapBtn = document.getElementById('image-viewer-ab-swap');
  if (!abSwapBtn && root) {
    abSwapBtn = document.createElement('button');
    abSwapBtn.type = 'button';
    abSwapBtn.id = 'image-viewer-ab-swap';
    abSwapBtn.className = 'viewer-ab-swap';
    abSwapBtn.setAttribute('aria-pressed', 'false');
    abSwapBtn.hidden = true;
    abSwapBtn.innerHTML = `
      <span id="image-viewer-ab-swap-primary">Target</span>
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m16 3 4 4-4 4"/><path d="M20 7H4"/><path d="m8 21-4-4 4-4"/><path d="M4 17h16"/>
      </svg>
      <span id="image-viewer-ab-swap-secondary">Control 1</span>
    `;
    root.appendChild(abSwapBtn);
  }
  abSwapPrimaryEl = document.getElementById('image-viewer-ab-swap-primary');
  abSwapSecondaryEl = document.getElementById('image-viewer-ab-swap-secondary');
  if (abSwapBtn && !abSwapBtn.dataset.bound) {
    abSwapBtn.dataset.bound = '1';
    abSwapBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      abSwapped = !abSwapped;
      try {
        localStorage.setItem(AB_SWAP_KEY, abSwapped ? '1' : '0');
      } catch { /* ignore storage errors */ }
      syncTripletRevealUI();
      root.focus({ preventScroll: true });
    });
  }
}

function syncAbSwapButton() {
  ensureAbSwapButton();
  if (!abSwapBtn) return;
  const triplet = isOpen() && isTripletEntry();
  abSwapBtn.hidden = !triplet;
  abSwapBtn.setAttribute('aria-pressed', abSwapped ? 'true' : 'false');
  if (abSwapPrimaryEl) abSwapPrimaryEl.textContent = abSwapped ? 'Control 1' : 'Target';
  if (abSwapSecondaryEl) abSwapSecondaryEl.textContent = abSwapped ? 'Target' : 'Control 1';
}

function syncTransformBar() {
  if (!transformBar) return;
  const entry = entries[currentIndex];
  const show = isOpen() && !isEditDatasetActive() && !isTripletEntry() && Boolean(entry?.path);
  transformBar.hidden = !show;
  const busy = transformBusy || healBusy;
  transformBar.classList.toggle('is-busy', busy);
  for (const btn of transformBar.querySelectorAll('button')) {
    btn.disabled = busy;
  }
  if (healToggleBtn) {
    healToggleBtn.setAttribute('aria-pressed', healMode ? 'true' : 'false');
  }
  if (healSizeWrap) {
    healSizeWrap.hidden = !healMode;
  }
  if (healSizeSlider) {
    healSizeSlider.value = String(healBrushSize);
    healSizeSlider.disabled = busy;
  }
  if (healSizeVal) {
    healSizeVal.textContent = String(healBrushSize);
  }
  if (healAutoCleanBtn) {
    const wm = show && entry?.path && !healDraftWasAutoCleaned ? getDetectedWatermarkBoxes(entry.path) : null;
    const count = wm?.boxes?.length || 0;
    healAutoCleanBtn.hidden = count === 0;
    const span = healAutoCleanBtn.querySelector('span');
    if (span) span.textContent = count > 1 ? `Clean (${count})` : 'Clean';
  }
  if (healUndoBtn) {
    healUndoBtn.hidden = healUndoCount <= 0;
  }
  if (healSaveBtn) {
    healSaveBtn.hidden = healUndoCount <= 0 || !healDraftPath;
  }
  renderDetectedWatermarkBoxes();
}

function setHealStatus(text, autoClearMs = 0, { loading = false } = {}) {
  if (healStatusTimer) {
    clearTimeout(healStatusTimer);
    healStatusTimer = null;
  }
  if (healStatusEl) {
    if (healStatusTextEl) healStatusTextEl.textContent = text || '';
    else healStatusEl.textContent = text || '';
    healStatusEl.hidden = !text;
  }
  if (healSpinnerEl) {
    healSpinnerEl.hidden = !loading;
  }
  if (healBusyPillEl) {
    healBusyPillEl.hidden = !loading;
    if (healBusyPillTextEl && loading) {
      healBusyPillTextEl.textContent = text || 'Processing…';
    }
  }
  if (text && autoClearMs > 0) {
    healStatusTimer = setTimeout(() => {
      healStatusTimer = null;
      if (healStatusEl && !healBusy) {
        if (healStatusTextEl) healStatusTextEl.textContent = '';
        else healStatusEl.textContent = '';
        healStatusEl.hidden = true;
      }
      if (healSpinnerEl) healSpinnerEl.hidden = true;
      if (healBusyPillEl) healBusyPillEl.hidden = true;
    }, autoClearMs);
  }
}

async function refreshHealUndoCount() {
  const entry = entries[currentIndex];
  if (!isOpen() || isTripletEntry() || !entry?.path) {
    healUndoCount = 0;
    healDraftPath = null;
    healDraftWasAutoCleaned = false;
    syncTransformBar();
    return;
  }
  try {
    const state = await invoke('get_inpaint_draft_state', { path: entry.path });
    if (entries[currentIndex]?.path === entry.path) {
      healUndoCount = Number(state?.undo_count || 0);
      healDraftPath = typeof state?.draft_path === 'string' ? state.draft_path : null;
      if (healUndoCount === 0) healDraftWasAutoCleaned = false;
      syncTransformBar();
    }
  } catch {
    healUndoCount = 0;
    healDraftPath = null;
    healDraftWasAutoCleaned = false;
    syncTransformBar();
  }
}

function renderDetectedWatermarkBoxes() {
  if (healBoxesLayer) {
    healBoxesLayer.remove();
    healBoxesLayer = null;
  }
  if (!isOpen() || isTripletEntry() || healDraftWasAutoCleaned || healUndoCount > 0 || (!healMode && !hoverCleanBoxes)) return;
  const entry = entries[currentIndex];
  const wm = entry?.path ? getDetectedWatermarkBoxes(entry.path) : null;
  if (!wm?.boxes?.length) return;
  const rect = img.getBoundingClientRect();
  const natW = img.naturalWidth || wm.width;
  const natH = img.naturalHeight || wm.height;
  if (!rect.width || !rect.height || !natW || !natH) return;

  healBoxesLayer = document.createElement('div');
  healBoxesLayer.className = 'viewer-heal-boxes';
  healBoxesLayer.style.left = `${rect.left}px`;
  healBoxesLayer.style.top = `${rect.top}px`;
  healBoxesLayer.style.width = `${rect.width}px`;
  healBoxesLayer.style.height = `${rect.height}px`;

  const sx = rect.width / natW;
  const sy = rect.height / natH;
  for (const b of wm.boxes) {
    const el = document.createElement('div');
    el.className = 'viewer-heal-box';
    el.style.left = `${b[0] * sx}px`;
    el.style.top = `${b[1] * sy}px`;
    el.style.width = `${Math.max(4, (b[2] - b[0]) * sx)}px`;
    el.style.height = `${Math.max(4, (b[3] - b[1]) * sy)}px`;
    healBoxesLayer.appendChild(el);
  }
  root.appendChild(healBoxesLayer);
}

function setHealBrushSize(size) {
  const clamped = Math.max(10, Math.min(120, Math.round(size)));
  healBrushSize = clamped;
  try { localStorage.setItem(HEAL_SIZE_KEY, String(clamped)); } catch { /* ignore */ }
  if (healSizeSlider) healSizeSlider.value = String(clamped);
  if (healSizeVal) healSizeVal.textContent = String(clamped);
  if (healCursorEl) {
    healCursorEl.style.width = `${clamped}px`;
    healCursorEl.style.height = `${clamped}px`;
  }
}

function layoutHealLayer() {
  if (!healMode || !healLayer || !healCanvas) return;
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height || !img.naturalWidth || !img.naturalHeight) return;
  healLayer.style.left = `${rect.left}px`;
  healLayer.style.top = `${rect.top}px`;
  healLayer.style.width = `${rect.width}px`;
  healLayer.style.height = `${rect.height}px`;
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.max(1, Math.round(rect.width * dpr));
  const ch = Math.max(1, Math.round(rect.height * dpr));
  if (healCanvas.width !== cw || healCanvas.height !== ch) {
    healCanvas.width = cw;
    healCanvas.height = ch;
    healCtx = healCanvas.getContext('2d');
    if (healCtx) healCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  if (!healMaskCanvas || healMaskCanvas.width !== img.naturalWidth || healMaskCanvas.height !== img.naturalHeight) {
    healMaskCanvas = document.createElement('canvas');
    healMaskCanvas.width = img.naturalWidth;
    healMaskCanvas.height = img.naturalHeight;
    healMaskCtx = healMaskCanvas.getContext('2d');
  }
  renderDetectedWatermarkBoxes();
}

function clearHealCanvases() {
  healHasInk = false;
  if (healCtx && healCanvas) {
    healCtx.save();
    healCtx.setTransform(1, 0, 0, 1, 0, 0);
    healCtx.clearRect(0, 0, healCanvas.width, healCanvas.height);
    healCtx.restore();
  }
  if (healMaskCtx && healMaskCanvas) {
    healMaskCtx.clearRect(0, 0, healMaskCanvas.width, healMaskCanvas.height);
  }
}

function drawHealSegment(fromPt, toPt) {
  if (!healCtx || !healMaskCtx || !healLayer) return;
  const rect = healLayer.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const scaleX = healMaskCanvas.width / rect.width;
  const scaleY = healMaskCanvas.height / rect.height;

  healCtx.save();
  healCtx.lineCap = 'round';
  healCtx.lineJoin = 'round';
  healCtx.strokeStyle = '#e64a4a';
  healCtx.fillStyle = '#e64a4a';
  healCtx.lineWidth = healBrushSize;
  if (fromPt.x === toPt.x && fromPt.y === toPt.y) {
    healCtx.beginPath();
    healCtx.arc(toPt.x, toPt.y, healBrushSize / 2, 0, Math.PI * 2);
    healCtx.fill();
  } else {
    healCtx.beginPath();
    healCtx.moveTo(fromPt.x, fromPt.y);
    healCtx.lineTo(toPt.x, toPt.y);
    healCtx.stroke();
  }
  healCtx.restore();

  const mLineW = healBrushSize * ((scaleX + scaleY) * 0.5);
  healMaskCtx.save();
  healMaskCtx.lineCap = 'round';
  healMaskCtx.lineJoin = 'round';
  healMaskCtx.strokeStyle = '#ffffff';
  healMaskCtx.fillStyle = '#ffffff';
  healMaskCtx.lineWidth = mLineW;
  if (fromPt.x === toPt.x && fromPt.y === toPt.y) {
    healMaskCtx.beginPath();
    healMaskCtx.arc(toPt.x * scaleX, toPt.y * scaleY, mLineW / 2, 0, Math.PI * 2);
    healMaskCtx.fill();
  } else {
    healMaskCtx.beginPath();
    healMaskCtx.moveTo(fromPt.x * scaleX, fromPt.y * scaleY);
    healMaskCtx.lineTo(toPt.x * scaleX, toPt.y * scaleY);
    healMaskCtx.stroke();
  }
  healMaskCtx.restore();
  healHasInk = true;
}

function waitForImageReload(url) {
  return new Promise((resolve) => {
    const onDone = () => {
      img.removeEventListener('load', onDone);
      img.removeEventListener('error', onDone);
      resolve();
    };
    img.addEventListener('load', onDone, { once: true });
    img.addEventListener('error', onDone, { once: true });
    img.src = url;
  });
}

async function runViewerInpaint({ boxes = null, maskPngB64 = null, isAutoClean = false } = {}) {
  if (healBusy || transformBusy || !isOpen() || isTripletEntry()) return;
  const entry = entries[currentIndex];
  if (!entry?.path) return;
  const path = entry.path;

  healBusy = true;
  if (healLayer) healLayer.classList.add('is-busy');
  if (healCursorEl) healCursorEl.hidden = true;
  setHealStatus(isAutoClean ? 'Cleaning watermarks…' : 'Healing…', 0, { loading: true });
  syncTransformBar();

  try {
    const resp = await invoke('inpaint_image', {
      path,
      boxes,
      maskPngB64,
    });
    if (resp?.changed && resp?.draft_path) {
      healDraftPath = String(resp.draft_path);
      healUndoCount = Number(resp.undo_count || healUndoCount + 1);
      if (isAutoClean) healDraftWasAutoCleaned = true;
      if (isOpen() && entries[currentIndex]?.path === path) {
        await waitForImageReload(convertFileSrc(healDraftPath));
      }
      clearHealCanvases();
      const ms = resp.elapsed_ms ? `${Math.round(resp.elapsed_ms)}ms` : '';
      const bk = resp.backend ? ` · ${resp.backend}` : '';
      setHealStatus(`Unsaved${ms ? ` (${ms}${bk})` : ''}`);
    } else {
      clearHealCanvases();
      if (healUndoCount === 0) setHealStatus('', 0);
    }
  } catch (err) {
    clearHealCanvases();
    console.error('inpaint_image failed:', err);
    setHealStatus('Heal failed', 2500);
  } finally {
    healBusy = false;
    if (healLayer) healLayer.classList.remove('is-busy');
    syncTransformBar();
  }
}

async function runViewerUndoHeal() {
  if (healBusy || transformBusy || !isOpen() || isTripletEntry()) return;
  const entry = entries[currentIndex];
  if (!entry?.path || healUndoCount <= 0) return;
  const path = entry.path;

  healBusy = true;
  setHealStatus('Undoing…', 0, { loading: true });
  syncTransformBar();
  try {
    const resp = await invoke('undo_inpaint', { path });
    healUndoCount = Number(resp?.undo_count || 0);
    healDraftPath = typeof resp?.draft_path === 'string' ? resp.draft_path : null;
    if (healUndoCount === 0) healDraftWasAutoCleaned = false;
    if (isOpen() && entries[currentIndex]?.path === path) {
      const nextUrl = healDraftPath ? convertFileSrc(healDraftPath) : viewerSrc(path);
      await waitForImageReload(nextUrl);
    }
    setHealStatus(healUndoCount > 0 ? 'Unsaved' : 'Reverted', healUndoCount > 0 ? 0 : 1200);
  } catch (err) {
    console.error('undo_inpaint failed:', err);
    setHealStatus('Undo failed', 2000);
  } finally {
    healBusy = false;
    syncTransformBar();
  }
}

async function runViewerSaveHeal() {
  if (healBusy || transformBusy || !isOpen() || isTripletEntry()) return;
  const entry = entries[currentIndex];
  if (!entry?.path || !healDraftPath || healUndoCount <= 0) return;
  const path = entry.path;
  const idx = currentIndex;
  const wasAuto = healDraftWasAutoCleaned;

  healBusy = true;
  setHealStatus('Saving…', 0, { loading: true });
  syncTransformBar();
  try {
    const saved = await invoke('save_inpaint_draft', { path });
    if (saved) {
      healUndoCount = 0;
      healDraftPath = null;
      healDraftWasAutoCleaned = false;
      editedVersions.set(path, Date.now());
      if (wasAuto) markWatermarkCleaned(path);
      if (isOpen() && entries[currentIndex]?.path === path) {
        await waitForImageReload(viewerSrc(path));
      }
      setHealStatus('Saved', 1600);
      try {
        await invoke('rethumb', {
          scanId: currentScanId,
          items: [{ index: idx, path }],
          highRes: highResThumbs,
        });
      } catch { /* best-effort thumbnail refresh */ }
    }
  } catch (err) {
    console.error('save_inpaint_draft failed:', err);
    setHealStatus('Save failed', 2500);
  } finally {
    healBusy = false;
    syncTransformBar();
  }
}

function beginHealResize(e, captureTarget) {
  e.preventDefault();
  e.stopPropagation();
  healResizing = true;
  healSuppressContextUntil = Date.now() + 500;
  healResizeOrigin = {
    x: e.clientX,
    y: e.clientY,
    size: healBrushSize,
  };
  try { captureTarget?.setPointerCapture(e.pointerId); } catch { /* best-effort */ }
  if (healCursorEl) {
    healCursorEl.hidden = false;
    healCursorEl.style.left = `${e.clientX}px`;
    healCursorEl.style.top = `${e.clientY}px`;
    healCursorEl.style.width = `${healBrushSize}px`;
    healCursorEl.style.height = `${healBrushSize}px`;
  }
  window.addEventListener('pointermove', onHealWindowResizeMove, true);
  window.addEventListener('pointerup', onHealWindowResizeUp, true);
  window.addEventListener('pointercancel', onHealWindowResizeUp, true);
}

function onHealWindowResizeMove(e) {
  if (!healResizing || !healResizeOrigin) return;
  e.preventDefault();
  e.stopPropagation();
  const dx = e.clientX - healResizeOrigin.x;
  setHealBrushSize(healResizeOrigin.size + dx * 0.6);
  if (healCursorEl) {
    healCursorEl.hidden = false;
    healCursorEl.style.left = `${healResizeOrigin.x}px`;
    healCursorEl.style.top = `${healResizeOrigin.y}px`;
    healCursorEl.style.width = `${healBrushSize}px`;
    healCursorEl.style.height = `${healBrushSize}px`;
  }
}

function onHealWindowResizeUp(e) {
  if (!healResizing) return;
  e.preventDefault();
  e.stopPropagation();
  healResizing = false;
  healResizeOrigin = null;
  healSuppressContextUntil = Date.now() + 400;
  window.removeEventListener('pointermove', onHealWindowResizeMove, true);
  window.removeEventListener('pointerup', onHealWindowResizeUp, true);
  window.removeEventListener('pointercancel', onHealWindowResizeUp, true);
  if (healCursorEl && !healBusy) {
    healCursorEl.style.left = `${e.clientX}px`;
    healCursorEl.style.top = `${e.clientY}px`;
  }
}

function onHealPointerDown(e) {
  if (healBusy || !healLayer) return;
  if (e.button === 2 && e.altKey) {
    beginHealResize(e, healLayer);
    return;
  }
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  layoutHealLayer();
  const rect = healLayer.getBoundingClientRect();
  const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
  healDrawing = true;
  healLastPt = pt;
  try { healLayer.setPointerCapture(e.pointerId); } catch { /* best-effort */ }
  drawHealSegment(pt, pt);
}

function onHealPointerMove(e) {
  if (!healLayer || healResizing) return;
  if (healCursorEl && !healBusy) {
    healCursorEl.hidden = false;
    healCursorEl.style.left = `${e.clientX}px`;
    healCursorEl.style.top = `${e.clientY}px`;
    healCursorEl.style.width = `${healBrushSize}px`;
    healCursorEl.style.height = `${healBrushSize}px`;
  }
  if (!healDrawing) return;
  e.preventDefault();
  e.stopPropagation();
  const rect = healLayer.getBoundingClientRect();
  const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
  drawHealSegment(healLastPt || pt, pt);
  healLastPt = pt;
}

function onHealPointerUp(e) {
  if (healResizing || !healDrawing) return;
  e.preventDefault();
  e.stopPropagation();
  healDrawing = false;
  healLastPt = null;
  if (!healHasInk || !healMaskCanvas) {
    clearHealCanvases();
    return;
  }
  const dataUrl = healMaskCanvas.toDataURL('image/png');
  const b64 = dataUrl.split(',')[1] || '';
  if (!b64) {
    clearHealCanvases();
    return;
  }
  void runViewerInpaint({ maskPngB64: b64, isAutoClean: false });
}

function onHealPointerLeave() {
  if (!healResizing && healCursorEl) healCursorEl.hidden = true;
}

function enterHealMode() {
  if (!isOpen() || isEditDatasetActive() || isTripletEntry() || healMode) return;
  if (cropMode) exitCrop();
  const rect = img.getBoundingClientRect();
  if (!img.naturalWidth || !rect.width || !rect.height) return;
  healMode = true;

  healLayer = document.createElement('div');
  healLayer.className = 'viewer-heal-layer';
  healCanvas = document.createElement('canvas');
  healCanvas.className = 'viewer-heal-canvas';
  healLayer.appendChild(healCanvas);
  root.appendChild(healLayer);

  healCursorEl = document.createElement('div');
  healCursorEl.className = 'viewer-heal-cursor';
  healCursorEl.hidden = true;
  root.appendChild(healCursorEl);

  healLayer.addEventListener('pointerdown', onHealPointerDown);
  healLayer.addEventListener('pointermove', onHealPointerMove);
  healLayer.addEventListener('pointerup', onHealPointerUp);
  healLayer.addEventListener('pointercancel', onHealPointerUp);
  healLayer.addEventListener('pointerleave', onHealPointerLeave);
  healLayer.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  healLayer.addEventListener('click', (e) => e.stopPropagation());
  window.addEventListener('resize', layoutHealLayer);

  layoutHealLayer();
  syncTransformBar();
}

function exitHealMode() {
  if (!healMode) return;
  healMode = false;
  healDrawing = false;
  healResizing = false;
  healResizeOrigin = null;
  healLastPt = null;
  healHasInk = false;
  window.removeEventListener('resize', layoutHealLayer);
  window.removeEventListener('pointermove', onHealWindowResizeMove, true);
  window.removeEventListener('pointerup', onHealWindowResizeUp, true);
  window.removeEventListener('pointercancel', onHealWindowResizeUp, true);
  if (healLayer) { healLayer.remove(); healLayer = null; }
  if (healCursorEl) { healCursorEl.remove(); healCursorEl = null; }
  healCanvas = null;
  healCtx = null;
  healMaskCanvas = null;
  healMaskCtx = null;
  syncTransformBar();
}

function toggleHealMode() {
  if (healMode) exitHealMode();
  else enterHealMode();
}

async function applyViewerTransform(op) {
  if (transformBusy || healBusy || !isOpen() || isEditDatasetActive() || isTripletEntry()) return;
  const entry = entries[currentIndex];
  if (!entry?.path) return;
  if (cropMode) exitCrop();
  if (healMode) exitHealMode();

  const path = entry.path;
  const idx = currentIndex;
  transformBusy = true;
  syncTransformBar();
  try {
    await invoke('transform_image', { path, op });
    editedVersions.set(path, Date.now());
    if (isOpen() && entries[currentIndex]?.path === path) {
      img.src = viewerSrc(path);
    }
    try {
      await invoke('rethumb', {
        scanId: currentScanId,
        items: [{ index: idx, path }],
        highRes: highResThumbs,
      });
    } catch { /* thumbnail refresh is best-effort */ }
  } catch (err) {
    console.error('transform_image failed:', err);
  } finally {
    transformBusy = false;
    syncTransformBar();
  }
}

function syncTripletDimsUI() {
  const entry = entries[currentIndex];
  if (!entry?.isTriplet) {
    if (abDimsEl) abDimsEl.hidden = true;
    if (c2DimsEl) c2DimsEl.hidden = true;
    return;
  }

  const targetDims = getSlotDims(entry, 'target', img);
  const c1Dims = getSlotDims(entry, 'control1', c1Img);
  const c2Dims = getSlotDims(entry, 'control2', c2Img);
  const showingC1 = isShowingControl1();

  if (abDimsEl) {
    abDimsEl.hidden = false;
    const shownDims = showingC1 ? c1Dims : targetDims;
    if (!shownDims) {
      setDimsReadout(abDimsEl, showingC1 ? 'Control 1 missing' : 'Target missing', 'mismatch');
    } else if (targetDims && c1Dims) {
      const match = dimsEqual(targetDims, c1Dims);
      setDimsReadout(abDimsEl, `${shownDims.width} \u00d7 ${shownDims.height}`, match ? 'match' : 'mismatch');
    } else {
      const hasOtherSlot = Boolean(showingC1 ? entry.slots?.target?.path : entry.slots?.control1?.path);
      setDimsReadout(abDimsEl, `${shownDims.width} \u00d7 ${shownDims.height}`, hasOtherSlot ? 'neutral' : 'mismatch');
    }
  }

  if (c2DimsEl) {
    c2DimsEl.hidden = false;
    if (!c2Dims) {
      setDimsReadout(c2DimsEl, 'Control 2 missing', 'mismatch');
    } else {
      setDimsReadout(c2DimsEl, `${c2Dims.width} \u00d7 ${c2Dims.height}`, 'neutral');
    }
  }
}

function syncTripletRevealUI() {
  const entry = entries[currentIndex];
  if (!abStage || !entry?.isTriplet) return;

  const hasTarget = Boolean(entry.slots?.target?.path);
  const hasC1 = Boolean(entry.slots?.control1?.path);
  const showingC1 = isShowingControl1();

  abStage.classList.toggle('is-revealing-c1', showingC1 && hasC1);

  if (abMissingEl) {
    if (!hasTarget && !hasC1) {
      abMissingEl.hidden = false;
      abMissingEl.classList.remove('image-viewer__missing-pane--overlay');
      abMissingEl.innerHTML = renderMissingMarkup('Missing Target & Control 1', entry.key);
    } else if (showingC1 && !hasC1) {
      abMissingEl.hidden = false;
      abMissingEl.classList.add('image-viewer__missing-pane--overlay');
      abMissingEl.innerHTML = renderMissingMarkup('Missing Control 1', entry.key);
    } else if (!showingC1 && !hasTarget) {
      abMissingEl.hidden = false;
      abMissingEl.classList.add('image-viewer__missing-pane--overlay');
      abMissingEl.innerHTML = renderMissingMarkup('Missing Target', entry.key);
    } else {
      abMissingEl.hidden = true;
      abMissingEl.classList.remove('image-viewer__missing-pane--overlay');
    }
  }

  if (abBadgeEl && abBadgeTextEl) {
    abBadgeEl.hidden = false;
    abBadgeEl.classList.remove(
      'image-viewer__stage-badge--target',
      'image-viewer__stage-badge--c1',
      'image-viewer__stage-badge--warn',
    );
    if (showingC1) {
      if (hasC1) {
        abBadgeEl.classList.add('image-viewer__stage-badge--c1');
        abBadgeTextEl.textContent = 'Control 1';
      } else {
        abBadgeEl.classList.add('image-viewer__stage-badge--warn');
        abBadgeTextEl.textContent = 'Control 1 missing';
      }
    } else if (hasTarget) {
      abBadgeEl.classList.add('image-viewer__stage-badge--target');
      abBadgeTextEl.textContent = 'Target';
    } else {
      abBadgeEl.classList.add('image-viewer__stage-badge--warn');
      abBadgeTextEl.textContent = 'Target missing';
    }
  }

  syncAbSwapButton();
  syncTripletDimsUI();
}

function resetRevealState() {
  abPointerActive = false;
  abKeyActive = false;
  abStage?.classList.remove('is-revealing-c1');
}

function renderViewerEntry(entry) {
  const triplet = isTripletEntry(entry);
  root.classList.toggle('image-viewer--triplet', triplet);

  if (!triplet) {
    resetRevealState();
    img.hidden = false;
    img.alt = entry.filename || '';
    img.src = viewerSrc(entry.path);
    if (c1Img) {
      c1Img.hidden = true;
      c1Img.classList.remove('image-viewer__c1-img--standalone');
      c1Img.removeAttribute('src');
      c1Img.alt = '';
    }
    if (abMissingEl) abMissingEl.hidden = true;
    if (abBadgeEl) abBadgeEl.hidden = true;
    if (abDimsEl) abDimsEl.hidden = true;
    if (abSwapBtn) abSwapBtn.hidden = true;
    if (c2Pane) c2Pane.hidden = true;
    if (c2Img) {
      c2Img.removeAttribute('src');
      c2Img.alt = '';
    }
    if (c2MissingEl) c2MissingEl.hidden = true;
    if (c2DimsEl) c2DimsEl.hidden = true;
    return;
  }

  const targetSlot = entry.slots?.target;
  const c1Slot = entry.slots?.control1;
  const c2Slot = entry.slots?.control2;

  if (targetSlot?.path) {
    img.hidden = false;
    img.alt = targetSlot.filename || '';
    img.src = viewerSrc(targetSlot.path);
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    img.alt = '';
  }

  if (c1Img) {
    if (c1Slot?.path) {
      c1Img.hidden = false;
      c1Img.classList.toggle('image-viewer__c1-img--standalone', !targetSlot?.path);
      c1Img.alt = c1Slot.filename || '';
      c1Img.src = viewerSrc(c1Slot.path);
    } else {
      c1Img.hidden = true;
      c1Img.classList.remove('image-viewer__c1-img--standalone');
      c1Img.removeAttribute('src');
      c1Img.alt = '';
    }
  }

  if (c2Pane) {
    c2Pane.hidden = false;
    if (c2Slot?.path) {
      if (c2Img) {
        c2Img.hidden = false;
        c2Img.alt = c2Slot.filename || '';
        c2Img.src = viewerSrc(c2Slot.path);
      }
      if (c2MissingEl) c2MissingEl.hidden = true;
    } else {
      if (c2Img) {
        c2Img.hidden = true;
        c2Img.removeAttribute('src');
        c2Img.alt = '';
      }
      if (c2MissingEl) {
        c2MissingEl.hidden = false;
        c2MissingEl.innerHTML = renderMissingMarkup('Missing Control 2', entry.key);
      }
    }
  }

  syncTripletRevealUI();
}

function showImage(index) {
  if (index < 0 || index >= entries.length) return;
  const entry = entries[index];
  if (!entry || (!entry.path && !entry.isTriplet)) return;
  flushCaption(); // save edits for the image we're leaving
  const prevPath = entries[currentIndex]?.path;
  if (prevPath && healUndoCount > 0) {
    invoke('discard_inpaint_draft', { path: prevPath }).catch(() => {});
  }
  healUndoCount = 0;
  healDraftPath = null;
  healDraftWasAutoCleaned = false;
  currentIndex = index;
  clearHealCanvases();
  setHealStatus('');
  renderViewerEntry(entry);
  loadCaptionForCurrent();
  updateCounter();
  void refreshHealUndoCount();
  syncTransformBar();
  scrollGridToIndex(index);
}

function updateCounter() {
  if (!counterEl) return;
  if (currentIndex < 0 || entries.length === 0) { counterEl.textContent = ''; return; }
  const entry = entries[currentIndex];
  if (entry?.isTriplet) {
    const parts = [entry.key, `${currentIndex + 1} / ${entries.length}`];
    if (!entry.complete && entry.missingSlots?.length) {
      const missing = entry.missingSlots.map((s) => EDIT_DATASET_SLOT_SHORT[s]).join(', ');
      parts.push(`\u26a0 Missing ${missing}`);
    }
    counterEl.textContent = parts.join(' \u00b7 ');
    return;
  }
  counterEl.textContent = `${currentIndex + 1} / ${entries.length}`;
}

async function deleteCurrentImage() {
  if (currentIndex < 0) return;
  const entry = entries[currentIndex];
  if (!entry) return;
  // Drop any pending caption edit for the image being deleted so flushCaption()
  // doesn't rewrite its sidecar after removal.
  if (captionDebounce) {
    clearTimeout(captionDebounce);
    captionDebounce = null;
  }
  const savedCaptionPath = captionEditPath;
  captionEditPath = null;
  if (entry.isTriplet) {
    const deleted = await runDeleteForTriplets([currentIndex]);
    if (deleted) {
      viewerAdvanceAfterDelete();
    } else {
      captionEditPath = savedCaptionPath;
      if (isOpen()) root.focus({ preventScroll: true });
    }
    return;
  }
  if (!entry.path) return;
  const targetPath = entry.path;
  if (healCursorEl) healCursorEl.hidden = true;
  // Reuse the shared confirm-modal + delete flow, then advance the viewer.
  await runDeleteForPaths([targetPath]);
  const stillPresent = entries.some((e) => e.path === targetPath);
  if (!stillPresent) {
    invoke('discard_inpaint_draft', { path: targetPath }).catch(() => {});
    healUndoCount = 0;
    healDraftPath = null;
    healDraftWasAutoCleaned = false;
    viewerAdvanceAfterDelete();
  } else {
    captionEditPath = savedCaptionPath;
    if (isOpen()) root.focus({ preventScroll: true });
  }
}

function navigate(delta) {
  const next = currentIndex + delta;
  if (next < 0 || next >= entries.length) return;
  showImage(next);
}

function flashCell(index) {
  const cell = visibleCells.get(index);
  if (!cell) return;
  cell.classList.remove('thumb-cell--viewer-flash');
  void cell.offsetWidth;
  cell.classList.add('thumb-cell--viewer-flash');
  cell.addEventListener('animationend', () => {
    cell.classList.remove('thumb-cell--viewer-flash');
  }, { once: true });
}

export function getViewerIndex() {
  return isOpen() ? currentIndex : -1;
}

export function closeViewerIfOpen() {
  if (isOpen()) closeImageViewer();
}

/**
 * Called after an image is deleted while the viewer is open.
 * The entries array has already been spliced, so show the next image
 * at the same index (or the previous one, or close if empty).
 */
export function viewerAdvanceAfterDelete() {
  if (!isOpen()) return;
  if (captionDebounce) {
    clearTimeout(captionDebounce);
    captionDebounce = null;
  }
  captionEditPath = null;
  if (entries.length === 0) { closeImageViewer(); return; }
  if (currentIndex >= entries.length) currentIndex = entries.length - 1;
  showImage(currentIndex);
  root.focus({ preventScroll: true });
}

function closeImageViewer() {
  if (!isOpen()) return;
  flushCaption(); // don't lose an unsaved edit on close
  if (cropMode) exitCrop();
  if (healMode) exitHealMode();
  hoverCleanBoxes = false;
  if (healBoxesLayer) { healBoxesLayer.remove(); healBoxesLayer = null; }
  setHealStatus('');
  healUndoCount = 0;
  healDraftPath = null;
  healDraftWasAutoCleaned = false;
  invoke('discard_inpaint_draft', { path: null }).catch(() => {});
  invoke('stop_lama_inpaint').catch(() => {});
  resetRevealState();
  const flashIdx = currentIndex;
  root.setAttribute('hidden', '');
  root.setAttribute('aria-hidden', 'true');
  root.classList.remove('image-viewer--triplet');
  document.body.style.overflow = '';
  img.removeAttribute('src');
  img.alt = '';
  img.hidden = false;
  if (c1Img) {
    c1Img.hidden = true;
    c1Img.removeAttribute('src');
    c1Img.alt = '';
  }
  if (c2Img) {
    c2Img.hidden = true;
    c2Img.removeAttribute('src');
    c2Img.alt = '';
  }
  if (c2Pane) c2Pane.hidden = true;
  if (abSwapBtn) abSwapBtn.hidden = true;
  if (transformBar) transformBar.hidden = true;
  if (abMissingEl) abMissingEl.hidden = true;
  if (abBadgeEl) abBadgeEl.hidden = true;
  if (abDimsEl) abDimsEl.hidden = true;
  if (c2MissingEl) c2MissingEl.hidden = true;
  if (c2DimsEl) c2DimsEl.hidden = true;
  currentIndex = -1;
  captionEditPath = null;
  if (captionInput) {
    captionInput.disabled = false;
    captionInput.placeholder = 'Caption…';
    captionInput.value = '';
  }
  setCaptionStatus('');
  if (boundKey) {
    document.removeEventListener('keydown', boundKey, true);
    boundKey = null;
  }
  if (boundKeyUp) {
    document.removeEventListener('keyup', boundKeyUp, true);
    boundKeyUp = null;
  }
  if (boundWheel) {
    root.removeEventListener('wheel', boundWheel);
    boundWheel = null;
  }
  if (boundContextMenu) {
    window.removeEventListener('contextmenu', boundContextMenu, true);
    boundContextMenu = null;
  }
  if (flashIdx >= 0) flashCell(flashIdx);
  window.dispatchEvent(new CustomEvent('image-viewer-closed'));
}

function openImageViewer(index) {
  if (!root || !img) return;
  if (index < 0 || index >= entries.length) return;
  const entry = entries[index];
  if (!entry || (!entry.path && !entry.isTriplet)) return;

  resetRevealState();
  currentIndex = index;
  renderViewerEntry(entry);
  root.removeAttribute('hidden');
  root.setAttribute('aria-hidden', 'false');
  syncAbSwapButton();
  void refreshHealUndoCount();
  syncTransformBar();
  document.body.style.overflow = 'hidden';
  if (counterEl) counterEl.hidden = false;
  loadCaptionForCurrent();
  updateCounter();

  boundKey = (e) => {
    // While the delete-confirm modal is open it owns the keyboard (Esc cancels
    // the delete, not the viewer).
    const modal = document.getElementById('delete-confirm-modal');
    if (modal && !modal.hidden) return;

    // While editing the caption, the textarea owns the keyboard — don't let
    // single-key shortcuts (x=delete, c=crop, arrows=navigate, space) fire.
    // Escape just blurs back to viewer control (blur saves via its handler).
    if (captionInput && e.target === captionInput) {
      if (e.key === 'Escape') {
        e.preventDefault();
        captionInput.blur();
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      if (cropMode) exitCrop();
      else if (healMode) exitHealMode();
      else closeImageViewer();
    } else if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey) && !cropMode) {
      if (!isTripletEntry() && healUndoCount > 0 && healDraftPath) {
        e.preventDefault();
        void runViewerSaveHeal();
      }
    } else if ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey) && !cropMode) {
      if (!isTripletEntry() && healUndoCount > 0) {
        e.preventDefault();
        void runViewerUndoHeal();
      }
    } else if ((e.key === 'b' || e.key === 'B') && !e.ctrlKey && !e.metaKey) {
      if (isTripletEntry() || isEditDatasetActive()) return;
      e.preventDefault();
      toggleHealMode();
    } else if (healMode && e.key === '[') {
      e.preventDefault();
      setHealBrushSize(healBrushSize - 6);
    } else if (healMode && e.key === ']') {
      e.preventDefault();
      setHealBrushSize(healBrushSize + 6);
    } else if ((e.key === 'x' || e.key === 'X') && !cropMode && !healBusy) {
      e.preventDefault();
      deleteCurrentImage();
    } else if (e.key === 'c' || e.key === 'C') {
      if (isTripletEntry()) return;
      if (healMode) exitHealMode();
      e.preventDefault();
      toggleCrop();
    } else if (e.key === ' ' && cropMode) {
      e.preventDefault();
      confirmCrop();
    } else if (e.key === ' ' && !cropMode && isTripletEntry()) {
      e.preventDefault();
      if (!abKeyActive) {
        abKeyActive = true;
        syncTripletRevealUI();
      }
    } else if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey) && cropMode) {
      e.preventDefault();
      confirmCrop();
    } else if (e.key === 'ArrowLeft' && !cropMode) { e.preventDefault(); navigate(-1); }
    else if (e.key === 'ArrowRight' && !cropMode) { e.preventDefault(); navigate(1); }
  };
  document.addEventListener('keydown', boundKey, true);

  boundKeyUp = (e) => {
    if (e.key === ' ' && abKeyActive) {
      abKeyActive = false;
      syncTripletRevealUI();
    }
  };
  document.addEventListener('keyup', boundKeyUp, true);

  boundWheel = (e) => {
    // Let the caption box scroll its own content instead of flipping images.
    if (captionPanel && captionPanel.contains(e.target)) return;
    e.preventDefault();
    if (healMode && (e.ctrlKey || e.metaKey)) {
      setHealBrushSize(healBrushSize + (e.deltaY < 0 ? 6 : -6));
      return;
    }
    if (healBusy) return;
    // Scrolling while cropping cancels the crop, then navigates as usual.
    if (cropMode) exitCrop();
    if (e.deltaY < 0) navigate(-1);
    else if (e.deltaY > 0) navigate(1);
  };
  root.addEventListener('wheel', boundWheel, { passive: false });

  boundContextMenu = (e) => {
    if (healMode || healResizing || Date.now() < healSuppressContextUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  window.addEventListener('contextmenu', boundContextMenu, true);

  window.dispatchEvent(new CustomEvent('image-viewer-opened'));
  // A pinned phrase palette opens a nonmodal dialog and otherwise leaves its
  // first button focused, intercepting preview shortcuts such as C.
  root.focus({ preventScroll: true });
}

// ── Crop tool ──────────────────────────────────────────────────────────────

function toggleCrop() {
  if (cropMode) exitCrop();
  else enterCrop();
}

function enterCrop() {
  if (!isOpen() || cropMode) return;
  const rect = img.getBoundingClientRect();
  if (!img.naturalWidth || !rect.width || !rect.height) return;
  cropMode = true;
  // Hide the image counter — the crop toolbar uses that reserved space.
  if (counterEl) counterEl.hidden = true;
  // Start with the selection covering the whole image; the user pulls it in.
  crop = { l: 0, t: 0, r: 1, b: 1 };

  cropLayer = document.createElement('div');
  cropLayer.className = 'viewer-crop-layer';
  cropSel = document.createElement('div');
  cropSel.className = 'viewer-crop-sel';
  // Wide invisible grab zones so a resize can start anywhere near a border, not
  // just on the small handle. Edges first, then corners on top of them so the
  // corner regions win (resize both axes).
  for (const pos of ['n', 'e', 's', 'w', 'nw', 'ne', 'se', 'sw']) {
    const gz = document.createElement('div');
    gz.className = `viewer-crop-grab viewer-crop-grab--${pos}`;
    gz.dataset.handle = pos;
    cropSel.appendChild(gz);
  }
  // Visible handles, drawn on top of the grab zones.
  for (const pos of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
    const hd = document.createElement('div');
    hd.className = `viewer-crop-handle viewer-crop-handle--${pos}`;
    hd.dataset.handle = pos;
    cropSel.appendChild(hd);
  }
  cropLayer.appendChild(cropSel);
  root.appendChild(cropLayer);

  cropToolbar = document.createElement('div');
  cropToolbar.className = 'viewer-crop-toolbar';
  const btnConfirm = document.createElement('button');
  btnConfirm.type = 'button';
  btnConfirm.className = 'viewer-crop-btn viewer-crop-btn--confirm';
  btnConfirm.textContent = 'Confirm';
  const btnCancel = document.createElement('button');
  btnCancel.type = 'button';
  btnCancel.className = 'viewer-crop-btn viewer-crop-btn--cancel';
  btnCancel.textContent = 'Cancel';
  cropToolbar.append(btnConfirm, btnCancel);
  root.appendChild(cropToolbar);

  btnConfirm.addEventListener('click', (e) => { e.stopPropagation(); confirmCrop(); });
  btnCancel.addEventListener('click', (e) => { e.stopPropagation(); exitCrop(); });
  cropSel.addEventListener('pointerdown', onCropPointerDown);
  window.addEventListener('resize', layoutCrop);

  layoutCrop();
}

function exitCrop() {
  cropMode = false;
  cropDrag = null;
  if (counterEl && isOpen()) counterEl.hidden = false;
  window.removeEventListener('resize', layoutCrop);
  window.removeEventListener('pointermove', onCropPointerMove);
  if (cropLayer) { cropLayer.remove(); cropLayer = null; }
  if (cropToolbar) { cropToolbar.remove(); cropToolbar = null; }
  cropSel = null;
}

function layoutCrop() {
  if (!cropMode || !cropLayer) return;
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  cropLayer.style.left = `${rect.left}px`;
  cropLayer.style.top = `${rect.top}px`;
  cropLayer.style.width = `${rect.width}px`;
  cropLayer.style.height = `${rect.height}px`;
  renderCropSel(rect);
  if (cropToolbar) {
    cropToolbar.style.left = `${rect.left + rect.width / 2}px`;
    cropToolbar.style.top = `${Math.min(rect.bottom + 12, window.innerHeight - 48)}px`;
  }
}

function renderCropSel(rect) {
  if (!cropSel) return;
  const r = rect || img.getBoundingClientRect();
  cropSel.style.left = `${crop.l * r.width}px`;
  cropSel.style.top = `${crop.t * r.height}px`;
  cropSel.style.width = `${(crop.r - crop.l) * r.width}px`;
  cropSel.style.height = `${(crop.b - crop.t) * r.height}px`;
}

function onCropPointerDown(e) {
  e.preventDefault();
  e.stopPropagation();
  const rect = img.getBoundingClientRect();
  cropDrag = {
    handle: e.target?.dataset?.handle || 'move',
    startX: e.clientX,
    startY: e.clientY,
    start: { ...crop },
    w: rect.width,
    h: rect.height,
  };
  window.addEventListener('pointermove', onCropPointerMove);
  window.addEventListener('pointerup', onCropPointerUp, { once: true });
}

function onCropPointerMove(e) {
  if (!cropDrag) return;
  const dx = (e.clientX - cropDrag.startX) / cropDrag.w;
  const dy = (e.clientY - cropDrag.startY) / cropDrag.h;
  const MIN = 0.02;
  let { l, t, r, b } = cropDrag.start;
  const h = cropDrag.handle;
  if (h === 'move') {
    const w = r - l;
    const ht = b - t;
    const nl = Math.min(Math.max(l + dx, 0), 1 - w);
    const nt = Math.min(Math.max(t + dy, 0), 1 - ht);
    l = nl; r = nl + w; t = nt; b = nt + ht;
  } else {
    if (h.includes('w')) l = Math.min(Math.max(l + dx, 0), r - MIN);
    if (h.includes('e')) r = Math.max(Math.min(r + dx, 1), l + MIN);
    if (h.includes('n')) t = Math.min(Math.max(t + dy, 0), b - MIN);
    if (h.includes('s')) b = Math.max(Math.min(b + dy, 1), t + MIN);
  }
  crop = { l, t, r, b };
  renderCropSel();
}

function onCropPointerUp() {
  cropDrag = null;
  window.removeEventListener('pointermove', onCropPointerMove);
}

async function confirmCrop() {
  const entry = entries[currentIndex];
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!entry?.path || !natW || !natH) { exitCrop(); return; }
  const path = entry.path;

  let x = Math.round(crop.l * natW);
  let y = Math.round(crop.t * natH);
  x = Math.max(0, Math.min(x, natW - 1));
  y = Math.max(0, Math.min(y, natH - 1));
  const w = Math.max(1, Math.min(Math.round((crop.r - crop.l) * natW), natW - x));
  const h = Math.max(1, Math.min(Math.round((crop.b - crop.t) * natH), natH - y));

  // No-op crop (full image) — just leave crop mode.
  if (x === 0 && y === 0 && w === natW && h === natH) { exitCrop(); return; }

  try {
    await invoke('crop_image', { path, x, y, width: w, height: h });
    // Bump this path's version so the viewer shows the cropped result now and on
    // every later navigation back to it (not the stale cached original).
    editedVersions.set(path, Date.now());
    img.src = viewerSrc(path);
    try {
      await invoke('rethumb', {
        scanId: currentScanId,
        items: [{ index: currentIndex, path }],
        highRes: highResThumbs,
      });
    } catch { /* thumbnail refresh is best-effort */ }
  } catch (err) {
    console.error('crop_image failed:', err);
  }
  exitCrop();
}

export function initImageViewer() {
  root = document.getElementById('image-viewer');
  img = document.getElementById('image-viewer-img');
  if (!root || !img) return;

  abStage = document.getElementById('image-viewer-ab-stage');
  c1Img = document.getElementById('image-viewer-c1-img');
  abMissingEl = document.getElementById('image-viewer-ab-missing');
  abBadgeEl = document.getElementById('image-viewer-ab-badge');
  abBadgeTextEl = document.getElementById('image-viewer-ab-badge-text');
  abDimsEl = document.getElementById('image-viewer-ab-dims');
  ensureAbSwapButton();
  c2Pane = document.getElementById('image-viewer-c2-pane');
  c2Stage = document.getElementById('image-viewer-c2-stage');
  c2Img = document.getElementById('image-viewer-c2-img');
  c2MissingEl = document.getElementById('image-viewer-c2-missing');
  c2DimsEl = document.getElementById('image-viewer-c2-dims');

  img.addEventListener('load', () => {
    if (isOpen() && isTripletEntry()) syncTripletDimsUI();
    if (isOpen() && healMode) layoutHealLayer();
    else if (isOpen() && hoverCleanBoxes) renderDetectedWatermarkBoxes();
  });
  c1Img?.addEventListener('load', () => {
    if (isOpen() && isTripletEntry()) syncTripletDimsUI();
  });
  c2Img?.addEventListener('load', () => {
    if (isOpen() && isTripletEntry()) syncTripletDimsUI();
  });

  captionPanel = document.getElementById('image-viewer-caption-panel');
  captionInput = document.getElementById('image-viewer-caption');
  captionStatusEl = document.getElementById('image-viewer-caption-status');

  transformBar = document.getElementById('image-viewer-transform-bar');
  healToggleBtn = document.getElementById('viewer-heal-toggle');
  healSizeWrap = document.getElementById('viewer-heal-size-wrap');
  healSizeSlider = document.getElementById('viewer-heal-size');
  healSizeVal = document.getElementById('viewer-heal-size-val');
  healAutoCleanBtn = document.getElementById('viewer-heal-autoclean');
  healUndoBtn = document.getElementById('viewer-heal-undo');
  healSaveBtn = document.getElementById('viewer-heal-save');
  healStatusEl = document.getElementById('viewer-heal-status');
  healStatusTextEl = document.getElementById('viewer-heal-status-text');
  healSpinnerEl = document.getElementById('viewer-heal-spinner');

  healBusyPillEl = document.createElement('div');
  healBusyPillEl.className = 'viewer-heal-busy-pill';
  healBusyPillEl.hidden = true;
  const pillSpin = document.createElement('span');
  pillSpin.className = 'viewer-heal-spinner';
  pillSpin.setAttribute('aria-hidden', 'true');
  healBusyPillTextEl = document.createElement('span');
  healBusyPillEl.append(pillSpin, healBusyPillTextEl);
  root.appendChild(healBusyPillEl);

  if (transformBar) {
    transformBar.addEventListener('pointerdown', (e) => e.stopPropagation());
    transformBar.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.target.closest('button[data-viewer-transform]');
      if (!btn || btn.disabled) return;
      void applyViewerTransform(btn.dataset.viewerTransform);
      root.focus({ preventScroll: true });
    });
  }

  healToggleBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleHealMode();
    root.focus({ preventScroll: true });
  });

  healSizeSlider?.addEventListener('input', () => {
    setHealBrushSize(Number(healSizeSlider.value));
  });

  healAutoCleanBtn?.addEventListener('mouseenter', () => {
    hoverCleanBoxes = true;
    renderDetectedWatermarkBoxes();
  });
  healAutoCleanBtn?.addEventListener('mouseleave', () => {
    hoverCleanBoxes = false;
    renderDetectedWatermarkBoxes();
  });
  healAutoCleanBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const entry = entries[currentIndex];
    const wm = entry?.path ? getDetectedWatermarkBoxes(entry.path) : null;
    if (!wm?.boxes?.length) return;
    hoverCleanBoxes = false;
    void runViewerInpaint({ boxes: wm.boxes, isAutoClean: true });
    root.focus({ preventScroll: true });
  });

  healUndoBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void runViewerUndoHeal();
    root.focus({ preventScroll: true });
  });

  healSaveBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    void runViewerSaveHeal();
    root.focus({ preventScroll: true });
  });

  // Allow Alt+Right-Click brush resize even if cursor is outside the image edge
  root.addEventListener('pointerdown', (e) => {
    if (healMode && !healBusy && e.button === 2 && e.altKey) {
      beginHealResize(e, root);
    }
  });

  window.addEventListener('image-edited-externally', (e) => {
    const p = e.detail?.path;
    if (!p) return;
    editedVersions.set(p, Date.now());
    if (isOpen() && entries[currentIndex]?.path === p) {
      img.src = viewerSrc(p);
    }
  });

  window.addEventListener('watermarks-updated', () => {
    if (isOpen()) syncTransformBar();
  });

  const paletteToggleBtn = document.getElementById('image-viewer-palette-toggle');
  const syncPaletteToggleUI = (enabled) => {
    if (!paletteToggleBtn) return;
    const on = !!enabled;
    paletteToggleBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const label = on ? 'Hide Caption Helper' : 'Show Caption Helper';
    paletteToggleBtn.setAttribute('data-tooltip', label);
    paletteToggleBtn.setAttribute('aria-label', label);
  };
  syncPaletteToggleUI(pinnedPreviewPalette);
  if (paletteToggleBtn) {
    paletteToggleBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    paletteToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setPinnedPreviewPalette(!pinnedPreviewPalette);
    });
  }
  window.addEventListener('preview-palette-setting-changed', (e) => {
    syncPaletteToggleUI(e.detail?.enabled);
  });

  const releasePointerReveal = () => {
    if (!abPointerActive) return;
    abPointerActive = false;
    syncTripletRevealUI();
    setTimeout(() => { suppressBackdropClose = false; }, 0);
  };

  if (abStage) {
    abStage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || cropMode || !isTripletEntry()) return;
      e.preventDefault();
      e.stopPropagation();
      abPointerActive = true;
      suppressBackdropClose = true;
      syncTripletRevealUI();
      try {
        abStage.setPointerCapture(e.pointerId);
      } catch {
        /* capture is best-effort */
      }
      window.addEventListener('pointerup', releasePointerReveal, { once: true });
      window.addEventListener('pointercancel', releasePointerReveal, { once: true });
      window.addEventListener('blur', releasePointerReveal, { once: true });
    });
    abStage.addEventListener('click', (e) => {
      if (isTripletEntry()) {
        e.stopPropagation();
      }
    });
  }

  if (c2Pane) {
    c2Pane.addEventListener('click', (e) => {
      if (isTripletEntry()) {
        e.stopPropagation();
      }
    });
  }

  if (abDimsEl) {
    abDimsEl.addEventListener('click', (e) => {
      if (isTripletEntry()) {
        e.stopPropagation();
      }
    });
  }

  if (abBadgeEl) {
    abBadgeEl.addEventListener('click', (e) => {
      if (isTripletEntry()) {
        e.stopPropagation();
      }
    });
  }

  if (captionInput) {
    captionInput.setAttribute('aria-keyshortcuts', 'Control+Space');
    captionInput.addEventListener('input', () => {
      captionDirty = true;
      if (isEditDatasetActive() && editDatasetSyncCaptions) {
        mirrorVisibleTripletCaptions(captionInput.value, captionInput);
      }
      setCaptionStatus('Editing…');
      if (captionDebounce) clearTimeout(captionDebounce);
      captionDebounce = setTimeout(() => {
        captionDebounce = null;
        flushCaption();
      }, 400);
    });
    captionInput.addEventListener('blur', flushCaption);
    // Keep a click-drag text selection bound to the box when the pointer leaves
    // it (user-select:none elsewhere otherwise collapses the selection).
    captionInput.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      try {
        captionInput.setPointerCapture(e.pointerId);
      } catch {
        /* capture is best-effort */
      }
    });
  }

  counterEl = document.createElement('div');
  counterEl.className = 'viewer-counter';
  root.appendChild(counterEl);

  root.addEventListener('click', (e) => {
    if (e.button !== 0) return;
    if (cropMode || healResizing || suppressBackdropClose) return;
    // Clicks inside the caption panel or transform toolbar must not dismiss the viewer.
    if (captionPanel && captionPanel.contains(e.target)) return;
    if (transformBar && transformBar.contains(e.target)) return;
    closeImageViewer();
  });

  gridContainer.addEventListener('click', (e) => {
    if (interactionMode === 'select') return;
    const wrap = e.target.closest('.thumb-cell__image-wrap');
    if (!wrap) return;
    const cell = wrap.closest('.thumb-cell');
    if (!cell) return;
    const index = +cell.dataset.index;
    if (Number.isNaN(index)) return;
    const entry = entries[index];
    if (!entry) return;
    if (entry.isTriplet) {
      if (e.target.closest('button, textarea, input')) return;
      e.preventDefault();
      e.stopPropagation();
      openImageViewer(index);
      return;
    }
    if (e.target.nodeName !== 'IMG') return;
    if (!entry.path) return;
    e.preventDefault();
    e.stopPropagation();
    openImageViewer(index);
  });
}
