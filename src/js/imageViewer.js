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
  const show = isOpen() && !isEditDatasetActive() && !isTripletEntry() && Boolean(entries[currentIndex]?.path);
  transformBar.hidden = !show;
  transformBar.classList.toggle('is-busy', transformBusy);
  for (const btn of transformBar.querySelectorAll('button')) {
    btn.disabled = transformBusy;
  }
}

async function applyViewerTransform(op) {
  if (transformBusy || !isOpen() || isEditDatasetActive() || isTripletEntry()) return;
  const entry = entries[currentIndex];
  if (!entry?.path) return;
  if (cropMode) exitCrop();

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
  currentIndex = index;
  renderViewerEntry(entry);
  loadCaptionForCurrent();
  updateCounter();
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
      else closeImageViewer();
    } else if ((e.key === 'x' || e.key === 'X') && !cropMode) {
      e.preventDefault();
      deleteCurrentImage();
    } else if (e.key === 'c' || e.key === 'C') {
      if (isTripletEntry()) return;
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
    if (cropMode || suppressBackdropClose) return;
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
