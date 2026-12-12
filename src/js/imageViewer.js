import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import {
  entries, interactionMode, gridContainer, CELL_GAP, currentScanId, highResThumbs,
  getCaptionForPath, setCaptionForPath,
} from './state.js';
import { columns, cellBlockHeight, visibleCells, syncVisibleCaptionInputsFromState } from './grid.js';
import { runDeleteForPaths } from './contextMenu.js';

let root;
let img;
let currentIndex = -1;
let currentTripletSlot = null;
let boundKey = null;
let boundWheel = null;
let counterEl = null;

// ── Caption editor (right-hand panel) ──
let captionPanel = null;
let captionInput = null;
let captionStatusEl = null;
let captionEditPath = null; // path currently bound to the textarea
let captionDebounce = null;

function setCaptionStatus(text) {
  if (captionStatusEl) captionStatusEl.textContent = text;
}

/** Persist the in-progress caption (if changed) for the path bound to the box. */
function flushCaption() {
  if (captionDebounce) {
    clearTimeout(captionDebounce);
    captionDebounce = null;
  }
  if (captionEditPath == null || !captionInput) return;
  const path = captionEditPath;
  const value = captionInput.value;
  if (getCaptionForPath(path) === value) return;
  setCaptionForPath(path, value);
  invoke('save_caption_sidecars', { captions: { [path]: value } }).catch(() => {});
  syncVisibleCaptionInputsFromState();
  setCaptionStatus('Saved');
}

/** Load the current image's caption into the box (after flushing the previous). */
function loadCaptionForCurrent() {
  if (!captionInput) return;
  const entry = entries[currentIndex];
  captionEditPath = entry?.path ?? null;
  captionInput.dataset.captionPath = captionEditPath ?? '';
  captionInput.value = entry ? getCaptionForPath(entry.path) : '';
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

function showImage(index) {
  if (index < 0 || index >= entries.length) return;
  const entry = entries[index];
  const slotEntry = entry?.isTriplet && currentTripletSlot ? entry.slots?.[currentTripletSlot] : null;
  const displayPath = slotEntry?.path || entry?.path;
  if (!displayPath) return;
  flushCaption(); // save edits for the image we're leaving
  currentIndex = index;
  img.alt = slotEntry?.filename || entry.filename || '';
  img.src = viewerSrc(displayPath);
  loadCaptionForCurrent();
  updateCounter();
  scrollGridToIndex(index);
}

function updateCounter() {
  if (!counterEl) return;
  if (currentIndex < 0 || entries.length === 0) { counterEl.textContent = ''; return; }
  counterEl.textContent = `${currentIndex + 1} / ${entries.length}`;
}

async function deleteCurrentImage() {
  if (currentIndex < 0) return;
  const entry = entries[currentIndex];
  if (!entry?.path) return;
  // Drop any pending caption edit for the image being deleted so flushCaption()
  // doesn't rewrite its sidecar after removal.
  if (captionDebounce) {
    clearTimeout(captionDebounce);
    captionDebounce = null;
  }
  captionEditPath = null;
  // Reuse the shared confirm-modal + delete flow, then advance the viewer.
  await runDeleteForPaths([entry.path]);
  viewerAdvanceAfterDelete();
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
  if (entries.length === 0) { closeImageViewer(); return; }
  if (currentIndex >= entries.length) currentIndex = entries.length - 1;
  showImage(currentIndex);
}

function closeImageViewer() {
  if (!isOpen()) return;
  flushCaption(); // don't lose an unsaved edit on close
  if (cropMode) exitCrop();
  const flashIdx = currentIndex;
  root.setAttribute('hidden', '');
  root.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
  img.removeAttribute('src');
  img.alt = '';
  currentIndex = -1;
  currentTripletSlot = null;
  captionEditPath = null;
  if (captionInput) captionInput.value = '';
  setCaptionStatus('');
  if (boundKey) {
    document.removeEventListener('keydown', boundKey, true);
    boundKey = null;
  }
  if (boundWheel) {
    root.removeEventListener('wheel', boundWheel);
    boundWheel = null;
  }
  if (flashIdx >= 0) flashCell(flashIdx);
  window.dispatchEvent(new CustomEvent('image-viewer-closed'));
}

function openImageViewer(index) {
  if (!root || !img) return;
  if (index < 0 || index >= entries.length) return;
  const entry = entries[index];
  if (!entry?.path) return;

  currentIndex = index;
  img.alt = entry.filename || '';
  img.src = viewerSrc(entry.path);
  root.removeAttribute('hidden');
  root.setAttribute('aria-hidden', 'false');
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
      else closeImageViewer();
    } else if ((e.key === 'x' || e.key === 'X') && !cropMode) {
      e.preventDefault();
      deleteCurrentImage();
    } else if (e.key === 'c' || e.key === 'C') {
      e.preventDefault();
      toggleCrop();
    } else if (e.key === ' ' && cropMode) {
      e.preventDefault();
      confirmCrop();
    } else if ((e.key === 's' || e.key === 'S') && (e.ctrlKey || e.metaKey) && cropMode) {
      e.preventDefault();
      confirmCrop();
    } else if (e.key === 'ArrowLeft' && !cropMode) { e.preventDefault(); navigate(-1); }
    else if (e.key === 'ArrowRight' && !cropMode) { e.preventDefault(); navigate(1); }
  };
  document.addEventListener('keydown', boundKey, true);

  boundWheel = (e) => {
    // Let the caption box scroll its own content instead of flipping images.
    if (captionPanel && captionPanel.contains(e.target)) return;
    e.preventDefault();
    // Scrolling while cropping cancels the crop, then navigates as usual.
    if (cropMode) exitCrop();
    if (e.deltaY < 0) navigate(-1);
    else if (e.deltaY > 0) navigate(1);
  };
  root.addEventListener('wheel', boundWheel, { passive: false });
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

  captionPanel = document.getElementById('image-viewer-caption-panel');
  captionInput = document.getElementById('image-viewer-caption');
  captionStatusEl = document.getElementById('image-viewer-caption-status');

  if (captionInput) {
    captionInput.setAttribute('aria-keyshortcuts', 'Control+Space');
    captionInput.addEventListener('input', () => {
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
    if (cropMode) return;
    // Clicks inside the caption panel must not dismiss the viewer.
    if (captionPanel && captionPanel.contains(e.target)) return;
    closeImageViewer();
  });

  gridContainer.addEventListener('click', (e) => {
    if (interactionMode === 'select') return;
    if (e.target.nodeName !== 'IMG') return;
    if (!e.target.closest('.thumb-cell__image-wrap')) return;
    const cell = e.target.closest('.thumb-cell');
    if (!cell) return;
    const index = +cell.dataset.index;
    if (Number.isNaN(index)) return;
    if (!entries[index]?.path) return;
    const slotEl = e.target.closest('.triplet-slot');
    currentTripletSlot = slotEl?.dataset?.slot || null;
    e.preventDefault();
    e.stopPropagation();
    openImageViewer(index);
  });
}
