import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import {
  entries, thumbPaths, thumbDims,
  thumbPathsByPath, thumbDimsByPath, tripletSlotIndexByPath,
  editDatasetLoadedPaths,
  setEditDatasetTotalImages, setEditDatasetIncompleteCount,
  isEditDatasetActive, editDatasetSyncCaptions,
  CELL_GAP, CELL_SIZE, CELL_SIZE_MIN, CELL_SIZE_MAX,
  BUFFER_ROWS,
  gridContainer, gridSpacer, gridViewport,
  selectedIndices,
  captionMode,
  captionTextHeight,
  getCaptionForPath,
  setCaptionForPath,
  setCaptionsForPathsBatch,
  isBookmarked,
  toggleBookmark,
  verifyFlaggedPaths,
  verifyReasons,
} from './state.js';
import {
  EDIT_DATASET_SLOTS,
  EDIT_DATASET_SLOT_LABELS,
  EDIT_DATASET_SLOT_SHORT,
} from './editDatasetMatching.js';
import { createThumbSpinner } from './thumbPulseSpinner.js';
import { computeAllLiveCheckReasonsMap } from './checkGridOverlay.js';
import { buildCaptionHighlightRegex, onCaptionHighlightChange } from './captionHighlight.js';

const CAPTION_GAP = 4;
const CAPTION_SYNC_CHUNK = 500;
const pendingCaptionWrites = new Map();
let pendingSyncedCaptionWrite = Promise.resolve();

function queueCaptionWrite(path, text) {
  const previous = pendingCaptionWrites.get(path) || Promise.resolve();
  const write = previous.catch(() => {}).then(() =>
    invoke('save_caption_sidecars', { captions: { [path]: text } })
  );
  pendingCaptionWrites.set(path, write);
  write.then(
    () => { if (pendingCaptionWrites.get(path) === write) pendingCaptionWrites.delete(path); },
    (error) => {
      if (pendingCaptionWrites.get(path) === write) pendingCaptionWrites.delete(path);
      console.error('save_caption_sidecars', error);
    },
  );
}

function queueSyncedCaptionWrite(paths, text) {
  const snapshot = [...paths];
  const write = pendingSyncedCaptionWrite.catch(() => {}).then(async () => {
    for (let i = 0; i < snapshot.length; i += CAPTION_SYNC_CHUNK) {
      const batch = {};
      for (const p of snapshot.slice(i, i + CAPTION_SYNC_CHUNK)) {
        batch[p] = text;
      }
      await invoke('save_caption_sidecars', { captions: batch });
    }
  });
  pendingSyncedCaptionWrite = write;
  write.catch((error) => {
    console.error('save_caption_sidecars (sync all)', error);
  });
}

export function mirrorVisibleTripletCaptions(text, sourceEl = null) {
  if (!isEditDatasetActive() || !editDatasetSyncCaptions) return;
  for (const cell of visibleCells.values()) {
    const ta = cell.querySelector('.thumb-caption-input');
    if (!ta || ta === sourceEl || ta.disabled) continue;
    if (ta.value !== text) {
      ta.value = text;
      const bd = cell.querySelector('.thumb-caption-backdrop');
      if (bd) renderCaptionHighlight(ta, bd);
    }
  }
}

export function commitCaptionEdit(path, text) {
  if (isEditDatasetActive() && editDatasetSyncCaptions) {
    const targetPaths = [];
    const seen = new Set();
    for (const entry of entries) {
      const tp = entry?.isTriplet ? entry.slots?.target?.path : entry?.path;
      if (tp && !seen.has(tp)) {
        seen.add(tp);
        targetPaths.push(tp);
      }
    }
    if (path && !seen.has(path)) {
      targetPaths.push(path);
    }
    if (targetPaths.length === 0) return { synced: false, count: 0 };
    setCaptionsForPathsBatch(targetPaths, text);
    queueSyncedCaptionWrite(targetPaths, text);
    syncVisibleCaptionInputsFromState();
    return { synced: true, count: targetPaths.length };
  }
  if (!path) return { synced: false, count: 0 };
  setCaptionForPath(path, text);
  queueCaptionWrite(path, text);
  return { synced: false, count: 1 };
}

export async function waitForCaptionWrite(path) {
  await pendingCaptionWrites.get(path);
  await pendingSyncedCaptionWrite.catch(() => {});
}

const TRIPLET_SLOT_GAP = 2;

export let columns = 1;
let containerWidth = 0;
export let effectiveCellSize = CELL_SIZE;
export let effectiveCellImageHeight = CELL_SIZE;
let lastContainerWidth = 0;
export const visibleCells = new Map();
let lastRenderStart = -1;
let lastRenderEnd = -1;
let rafPending = false;

export function cellBlockHeight() {
  if (!captionMode) {
    return effectiveCellImageHeight;
  }
  return effectiveCellImageHeight + CAPTION_GAP + captionTextHeight;
}

function rowStride() {
  return cellBlockHeight() + CELL_GAP;
}

/** Width available for thumbnails inside the padded viewport content box */
function layoutContentWidth() {
  if (!gridViewport) {
    const w = gridContainer.clientWidth || 320;
    return Math.max(1, w - CELL_GAP * 3);
  }
  const cs = getComputedStyle(gridViewport);
  const pl = Number.parseFloat(cs.paddingLeft) || CELL_GAP;
  const pr = Number.parseFloat(cs.paddingRight) || CELL_GAP;
  const inner = gridViewport.clientWidth - pl - pr;
  return Math.max(1, inner);
}

/**
 * Fits `columns × (effectiveCellSize + CELL_GAP) == layoutWidth` so rows span the viewport.
 * Uses clamped CELL_SIZE as the sizing target when choosing column count (more columns ⇔ narrower target).
 */
export function calcColumns() {
  const W = layoutContentWidth();
  containerWidth = W;
  const G = CELL_GAP;
  const targetCell = Math.min(CELL_SIZE_MAX, Math.max(CELL_SIZE_MIN, CELL_SIZE));

  if (isEditDatasetActive()) {
    const targetTripletWidth = targetCell * 3 + TRIPLET_SLOT_GAP * 2;
    let n = Math.max(1, Math.floor(W / (targetTripletWidth + G)));
    let cw = W / n - G;
    while (n > 1 && cw <= 120) {
      n -= 1;
      cw = W / n - G;
    }
    columns = n;
    effectiveCellSize = Number.isFinite(cw) && cw > 0 ? cw : Math.max(targetTripletWidth * 0.5, 240);
    effectiveCellImageHeight = Math.max(56, Math.round((effectiveCellSize - TRIPLET_SLOT_GAP * 2) / 3));
    return;
  }

  let n = Math.max(1, Math.floor(W / (targetCell + G)));
  let S = W / n - G;
  while (n > 1 && S <= 4) {
    n -= 1;
    S = W / n - G;
  }
  columns = n;
  effectiveCellSize = Number.isFinite(S) && S > 0 ? S : Math.max(targetCell * 0.5, CELL_SIZE_MIN);
  effectiveCellImageHeight = effectiveCellSize;
}

/** Invalidate virtual scroll bookkeeping and reschedule render (preserve thumb DOM); run after calcColumns(). */
export function relayoutGridViewport() {
  updateSpacer();
  lastRenderStart = -1;
  lastRenderEnd = -1;
  lastContainerWidth = -1;
  scheduleRender();
}

function totalRows() {
  return Math.ceil(entries.length / columns);
}

function totalHeight() {
  return totalRows() * rowStride() + CELL_GAP;
}

export function updateSpacer() {
  gridSpacer.style.height = totalHeight() + 'px';
}

function getVisibleRange() {
  const scrollTop = gridContainer.scrollTop;
  const viewH = gridContainer.clientHeight;
  const rh = rowStride();

  const firstRow = Math.max(0, Math.floor(scrollTop / rh) - BUFFER_ROWS);
  const lastRow = Math.min(totalRows() - 1, Math.ceil((scrollTop + viewH) / rh) + BUFFER_ROWS);

  const startIdx = firstRow * columns;
  const endIdx = Math.min(entries.length - 1, (lastRow + 1) * columns - 1);

  return { startIdx, endIdx, firstRow };
}

function applyCellSize(el) {
  const h = cellBlockHeight();
  el.style.width = `${effectiveCellSize}px`;
  el.style.height = `${h}px`;
  const imageWrap = el.querySelector('.thumb-cell__image-wrap');
  if (imageWrap) {
    imageWrap.style.height = `${effectiveCellImageHeight}px`;
  }
  const cap = el.querySelector('.thumb-caption-wrap');
  if (cap) {
    cap.hidden = !captionMode;
  }
}

function renderCells() {
  rafPending = false;

  if (entries.length === 0) return;

  const { startIdx, endIdx } = getVisibleRange();
  const widthChanged = containerWidth !== lastContainerWidth;
  const rangeChanged = startIdx !== lastRenderStart || endIdx !== lastRenderEnd;

  if (!rangeChanged && !widthChanged) return;
  lastRenderStart = startIdx;
  lastRenderEnd = endIdx;
  lastContainerWidth = containerWidth;

  const needed = new Set();
  for (let i = startIdx; i <= endIdx; i += 1) needed.add(i);

  for (const [idx, el] of visibleCells) {
    if (!needed.has(idx)) {
      for (const spin of el.querySelectorAll('.thumb-spinner')) {
        if (spin._stopPulse) spin._stopPulse();
      }
      el.remove();
      visibleCells.delete(idx);
    }
  }

  for (let i = startIdx; i <= endIdx; i += 1) {
    if (visibleCells.has(i)) {
      const el = visibleCells.get(i);
      applyCellSize(el);
      positionCell(el, i);
      syncCellSelectStyle(el);
      syncCellBookmarkStyle(el);
    } else {
      const cell = createCell(i);
      positionCell(cell, i);
      gridViewport.appendChild(cell);
      visibleCells.set(i, cell);
    }
  }
  refreshCheckGridOverlay();
}

function positionCell(cell, index) {
  const col = index % columns;
  const row = Math.floor(index / columns);
  const x = CELL_GAP + col * (effectiveCellSize + CELL_GAP);
  const y = CELL_GAP + row * rowStride();
  cell.style.transform = `translate(${x}px, ${y}px)`;
}

function updateTripletInfoBar(cell, entry) {
  const dimsEl = cell.querySelector('.thumb-info-dims');
  if (!dimsEl) return;

  if (!entry.complete) {
    const missingNames = entry.missingSlots.map((s) => EDIT_DATASET_SLOT_SHORT[s]);
    dimsEl.className = 'thumb-info-dims thumb-info-warning';
    dimsEl.textContent = `\u26a0 Missing ${missingNames.join(', ')}`;
    dimsEl.title = entry.missingSlots
      .map((s) => `Missing ${entry.key} in ${EDIT_DATASET_SLOT_LABELS[s]}`)
      .join('\n');
    return;
  }

  const slotDims = EDIT_DATASET_SLOTS.map((slot) => {
    const p = entry.slots[slot]?.path;
    return p ? thumbDimsByPath.get(p) : null;
  });

  if (slotDims[0] && slotDims[2]) {
    const [d1, d2, d3] = slotDims;
    const same = d1.width === d3.width && d1.height === d3.height;
    if (same) {
      dimsEl.className = 'thumb-info-dims';
      dimsEl.textContent = `${d3.width}\u00d7${d3.height}`;
    } else {
      dimsEl.className = 'thumb-info-dims thumb-info-dims--mismatch';
      dimsEl.textContent = `${d3.width}\u00d7${d3.height} · Diff`;
    }
    const c2Label = d2 ? `${d2.width}\u00d7${d2.height}` : '—';
    dimsEl.title = `C1: ${d1.width}\u00d7${d1.height}  |  C2: ${c2Label}  |  Target: ${d3.width}\u00d7${d3.height}`;
  } else {
    dimsEl.className = 'thumb-info-dims';
    dimsEl.textContent = '';
    dimsEl.title = '';
  }
}

function createTripletSlotElement(entry, slot, tripletIndex) {
  const slotEntry = entry.slots[slot];
  const slotEl = document.createElement('div');
  slotEl.className = 'triplet-slot';
  slotEl.dataset.slot = slot;

  const badge = document.createElement('span');
  badge.className = 'triplet-slot__badge';
  badge.textContent = EDIT_DATASET_SLOT_SHORT[slot];
  slotEl.appendChild(badge);

  if (!slotEntry) {
    slotEl.classList.add('triplet-slot--missing');
    slotEl.title = `Missing "${entry.key}" in ${EDIT_DATASET_SLOT_LABELS[slot]}`;
    slotEl.innerHTML += `
      <svg class="triplet-slot__missing-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/>
        <line x1="12" y1="9" x2="12" y2="13"/>
        <line x1="12" y1="17" x2="12.01" y2="17"/>
      </svg>
      <span class="triplet-slot__missing-title">Missing</span>
      <span class="triplet-slot__missing-sub">${EDIT_DATASET_SLOT_LABELS[slot]}</span>
    `;
    return slotEl;
  }

  slotEl.dataset.path = slotEntry.path;
  slotEl.title = `${EDIT_DATASET_SLOT_LABELS[slot]}: ${slotEntry.filename}`;
  slotEl.classList.add('triplet-slot--loading');
  slotEl.appendChild(createThumbSpinner());

  const cachedThumb = thumbPathsByPath.get(slotEntry.path);
  if (cachedThumb !== undefined) {
    loadTripletSlotThumb(slotEl, slotEntry.path, cachedThumb, null, tripletIndex);
  }

  return slotEl;
}

function createCell(index) {
  const entry = entries[index];
  const isTriplet = Boolean(entry.isTriplet);
  const filePath = entry.path;
  const cell = document.createElement('div');
  cell.className = isTriplet
    ? `thumb-cell thumb-cell--triplet${entry.complete ? '' : ' thumb-cell--triplet-incomplete'}`
    : 'thumb-cell thumb-cell--loading';
  cell.style.position = 'absolute';
  cell.dataset.index = String(index);
  applyCellSize(cell);

  const imageWrap = document.createElement('div');
  imageWrap.className = isTriplet
    ? 'thumb-cell__image-wrap thumb-cell__image-wrap--triplet'
    : 'thumb-cell__image-wrap';
  imageWrap.style.width = '100%';
  imageWrap.style.height = `${effectiveCellImageHeight}px`;

  const infoBar = document.createElement('div');
  infoBar.className = 'thumb-info';

  const nameEl = document.createElement('span');
  nameEl.className = 'thumb-info-name';
  nameEl.textContent = isTriplet ? entry.key : entry.filename.replace(/\.[^.]+$/, '');
  infoBar.appendChild(nameEl);

  const dimsEl = document.createElement('span');
  dimsEl.className = 'thumb-info-dims';
  if (!isTriplet) {
    const dims = thumbDims.get(index);
    if (dims) dimsEl.textContent = `${dims.width}\u00d7${dims.height}`;
  }
  infoBar.appendChild(dimsEl);

  if (isTriplet) {
    for (const slot of EDIT_DATASET_SLOTS) {
      imageWrap.appendChild(createTripletSlotElement(entry, slot, index));
    }
    imageWrap.appendChild(infoBar);
  } else {
    const bookmarkBtn = document.createElement('button');
    bookmarkBtn.className = 'thumb-bookmark-btn';
    bookmarkBtn.setAttribute('aria-label', 'Toggle bookmark');
    bookmarkBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>';
    imageWrap.appendChild(bookmarkBtn);

    imageWrap.appendChild(infoBar);
    imageWrap.appendChild(createThumbSpinner());
  }

  const captionWrap = document.createElement('div');
  captionWrap.className = 'thumb-caption-wrap';
  // Highlight backdrop: sits behind the (transparent) textarea and shows the
  // search-term matches. Textareas can't hold markup, so this mirrors the text
  // with <mark>s aligned under it.
  const backdrop = document.createElement('div');
  backdrop.className = 'thumb-caption-backdrop';
  backdrop.setAttribute('aria-hidden', 'true');
  const captionPath = isTriplet ? (entry.slots?.target?.path || '') : filePath;
  const ta = document.createElement('textarea');
  ta.className = 'thumb-caption-input';
  ta.dataset.captionPath = captionPath;
  ta.setAttribute('aria-keyshortcuts', 'Control+Space');
  ta.setAttribute('rows', '2');
  ta.setAttribute('placeholder', isTriplet && !captionPath ? 'Target image missing' : 'Caption…');
  ta.setAttribute('spellcheck', 'true');
  ta.disabled = Boolean(isTriplet && !captionPath);
  ta.value = captionPath ? getCaptionForPath(captionPath) : '';
  let debounceT = null;
  let dirty = false;
  ta.addEventListener('input', () => {
    if (!captionPath) return;
    dirty = true;
    renderCaptionHighlight(ta, backdrop);
    if (isEditDatasetActive() && editDatasetSyncCaptions) {
      mirrorVisibleTripletCaptions(ta.value, ta);
    }
    if (debounceT) clearTimeout(debounceT);
    debounceT = setTimeout(() => {
      debounceT = null;
      dirty = false;
      commitCaptionEdit(captionPath, ta.value);
    }, 400);
  });
  // Keep the highlight backdrop scrolled in lockstep with the textarea.
  ta.addEventListener('scroll', () => {
    backdrop.scrollTop = ta.scrollTop;
    backdrop.scrollLeft = ta.scrollLeft;
  });
  ta.addEventListener('blur', () => {
    if (!captionPath) return;
    if (debounceT) {
      clearTimeout(debounceT);
      debounceT = null;
    }
    if (!dirty) return;
    dirty = false;
    commitCaptionEdit(captionPath, ta.value);
  });
  ta.addEventListener(
    'wheel',
    (e) => {
      if (document.activeElement === ta) {
        // Focused: scroll the caption box itself.
        e.preventDefault();
        e.stopPropagation();
        ta.scrollTop += e.deltaY;
      } else {
        // Not focused: don't let the caption box swallow the wheel — scroll the
        // grid instead, so passing the cursor over a caption doesn't hijack it.
        e.preventDefault();
        if (gridContainer) gridContainer.scrollTop += e.deltaY;
      }
    },
    { passive: false }
  );
  // Keep a click-drag text selection bound to this box even when the pointer
  // leaves it. Without capture, dragging out over the surrounding grid (which is
  // user-select:none) collapses the selection in WebView2. Capture auto-releases
  // on pointerup.
  ta.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    try {
      ta.setPointerCapture(e.pointerId);
    } catch {
      /* capture is best-effort */
    }
  });
  captionWrap.appendChild(backdrop);
  captionWrap.appendChild(ta);
  renderCaptionHighlight(ta, backdrop);
  captionWrap.hidden = !captionMode;

  cell.appendChild(imageWrap);
  cell.appendChild(captionWrap);

  if (isTriplet) {
    updateTripletInfoBar(cell, entry);
  } else {
    const thumbPath = thumbPaths.get(index);
    if (thumbPath) {
      loadThumbIntoCell(cell, thumbPath, index);
    }
  }

  syncCellSelectStyle(cell);
  syncCellBookmarkStyle(cell);
  syncCellVerifyFlag(cell);
  return cell;
}

export function syncCellSelectStyle(cell) {
  const index = +cell.dataset.index;
  if (Number.isNaN(index)) return;
  cell.classList.toggle('thumb-cell--selected', selectedIndices.has(index));
}

export function refreshCheckGridOverlay() {
  const reasonsByIndex = computeAllLiveCheckReasonsMap();
  for (const [idx, cell] of visibleCells) {
    const reasons = reasonsByIndex.get(idx) || [];
    const isAlert = reasons.length > 0;
    cell.classList.toggle('thumb-cell--check-alert', isAlert);
    const wrap = cell.querySelector('.thumb-cell__image-wrap');
    if (!wrap) continue;
    let hint = wrap.querySelector('.thumb-check-hint');
    if (!isAlert) {
      hint?.remove();
      continue;
    }
    if (!hint) {
      hint = document.createElement('div');
      hint.className = 'thumb-check-hint';
      wrap.appendChild(hint);
    }
    hint.textContent = reasons.join('   ·   ');
  }
}

export function refreshVisibleSelectStyles() {
  for (const cell of visibleCells.values()) {
    syncCellSelectStyle(cell);
  }
}

export function syncCellBookmarkStyle(cell) {
  const index = +cell.dataset.index;
  if (Number.isNaN(index)) return;
  const entry = entries[index];
  const active = !!(entry && isBookmarked(entry.path));
  cell.classList.toggle('thumb-cell--bookmarked', active);
  const btn = cell.querySelector('.thumb-bookmark-btn');
  if (btn) btn.classList.toggle('active', active);
}

export function refreshVisibleBookmarkStyles() {
  for (const cell of visibleCells.values()) {
    syncCellBookmarkStyle(cell);
  }
}

function syncCellVerifyFlag(cell) {
  const index = +cell.dataset.index;
  if (Number.isNaN(index)) return;
  const entry = entries[index];
  const flagged = !!(entry && verifyFlaggedPaths.has(entry.path));
  cell.classList.toggle('thumb-cell--verify-flagged', flagged);
  const wrap = cell.querySelector('.thumb-cell__image-wrap');
  if (!wrap) return;
  let badge = wrap.querySelector('.thumb-verify-badge');
  if (!flagged) {
    badge?.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement('div');
    badge.className = 'thumb-verify-badge';

    const dismissBtn = document.createElement('button');
    dismissBtn.className = 'thumb-verify-dismiss';
    dismissBtn.type = 'button';
    dismissBtn.innerHTML = '&times;';
    dismissBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      verifyFlaggedPaths.delete(entry.path);
      verifyReasons.delete(entry.path);
      syncCellVerifyFlag(cell);
    });

    const text = document.createElement('span');
    text.className = 'thumb-verify-badge-text';
    badge.appendChild(dismissBtn);
    badge.appendChild(text);
    wrap.appendChild(badge);
  }
  const textEl = badge.querySelector('.thumb-verify-badge-text');
  if (textEl) textEl.textContent = verifyReasons.get(entry.path) || 'Flagged';
}

export function refreshVisibleVerifyFlags() {
  for (const cell of visibleCells.values()) {
    syncCellVerifyFlag(cell);
  }
}

let thumbLoadVersion = 0;

export function loadTripletSlotThumb(slotOrCell, sourcePath, thumbPath, slotName, tripletIndex) {
  const cell = slotOrCell.classList?.contains('thumb-cell')
    ? slotOrCell
    : slotOrCell.closest?.('.thumb-cell');
  const slotEl = slotOrCell.classList?.contains('triplet-slot')
    ? slotOrCell
    : cell?.querySelector(`.triplet-slot[data-slot="${slotName}"]`);
  if (!slotEl) return;

  slotEl.classList.remove('triplet-slot--loading');
  slotEl.classList.remove('triplet-slot--error');
  const spin = slotEl.querySelector('.thumb-spinner');
  if (spin?._stopPulse) spin._stopPulse();
  spin?.remove();

  for (const previous of slotEl.querySelectorAll('img')) {
    previous.onload = null;
    previous.onerror = null;
    previous.remove();
  }

  if (!thumbPath) {
    slotEl.classList.add('triplet-slot--error');
    return;
  }

  const img = document.createElement('img');
  img.draggable = false;
  const src = `${convertFileSrc(thumbPath)}?v=${Date.now()}-${++thumbLoadVersion}`;
  img.onload = () => {
    img.classList.add('loaded');
    const dims = thumbDimsByPath.get(sourcePath);
    const slotKey = slotEl.dataset.slot;
    const entry = entries[tripletIndex];
    const slotEntry = entry?.slots?.[slotKey];
    if (dims && slotEntry) {
      slotEl.title = `${EDIT_DATASET_SLOT_LABELS[slotKey]}: ${slotEntry.filename} (${dims.width}\u00d7${dims.height})`;
    }
    if (cell && entry?.isTriplet) {
      updateTripletInfoBar(cell, entry);
    }
  };
  img.onerror = () => {
    img.remove();
    slotEl.classList.add('triplet-slot--error');
  };
  img.src = src;
  slotEl.insertBefore(img, slotEl.firstChild);
}

export function loadThumbIntoCell(cell, thumbPath, index) {
  cell.classList.remove('thumb-cell--loading');
  cell.classList.remove('thumb-cell--error');
  const wrap = cell.querySelector('.thumb-cell__image-wrap');
  if (!wrap) {
    return;
  }
  const spin = wrap.querySelector('.thumb-spinner');
  if (spin?._stopPulse) spin._stopPulse();
  spin?.remove();
  // Discard prior pending loads as well as the displayed image.
  for (const previous of wrap.querySelectorAll('img')) {
    previous.onload = null;
    previous.onerror = null;
    previous.remove();
  }
  const img = document.createElement('img');
  img.draggable = false;
  // Regeneration can overwrite the same cache path; bypass WebView's image cache.
  const src = thumbPath ? `${convertFileSrc(thumbPath)}?v=${Date.now()}-${++thumbLoadVersion}` : '';
  img.onload = () => {
    img.classList.add('loaded');
    const d = thumbDims.get(index);
    if (d) {
      const dimsEl = cell.querySelector('.thumb-info-dims');
      if (dimsEl) dimsEl.textContent = `${d.width}\u00d7${d.height}`;
    }
  };
  img.onerror = () => {
    img.remove();
    cell.classList.add('thumb-cell--error');
  };
  if (!src) {
    cell.classList.add('thumb-cell--error');
    return;
  }
  img.src = src;
  wrap.insertBefore(img, wrap.firstChild);
  refreshCheckGridOverlay();
}

export function scheduleRender() {
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(renderCells);
  }
}

function relayoutGridAfterCaptionLayoutChange() {
  if (entries.length === 0) return;
  updateSpacer();
  lastRenderStart = -1;
  lastRenderEnd = -1;
  scheduleRender();
}

/**
 * Recompute scroll extent and cell positions when caption text height changes,
 * without destroying thumbnail DOM (avoids image flash from fullReset).
 */
export function relayoutAfterCaptionHeightChange() {
  if (!captionMode) return;
  relayoutGridAfterCaptionLayoutChange();
}

/**
 * Recompute when caption mode is toggled; row height changes but columns do not.
 * Do not use fullReset() here — that tears down cells and reloads all thumbnails.
 */
export function relayoutAfterCaptionModeToggle() {
  relayoutGridAfterCaptionLayoutChange();
}

/**
 * Paint the search-term matches into a caption box's highlight backdrop. The
 * backdrop mirrors the full text (transparent) with <mark>s around matches, so
 * only the highlights show behind the textarea's own visible text.
 */
function renderCaptionHighlight(ta, backdrop) {
  if (!backdrop || !ta) return;
  const re = buildCaptionHighlightRegex();
  backdrop.replaceChildren();
  if (!re) return; // no active term → nothing to highlight

  const text = ta.value;
  let last = 0;
  let any = false;
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(text)) !== null) {
    any = true;
    if (m.index > last) backdrop.appendChild(document.createTextNode(text.slice(last, m.index)));
    const mark = document.createElement('mark');
    mark.className = 'thumb-caption-hl';
    mark.textContent = m[0];
    backdrop.appendChild(mark);
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex += 1; // guard zero-width loops
  }
  if (!any) {
    backdrop.replaceChildren();
    return;
  }
  if (last < text.length) backdrop.appendChild(document.createTextNode(text.slice(last)));
  backdrop.scrollTop = ta.scrollTop;
  backdrop.scrollLeft = ta.scrollLeft;
}

// Repaint every visible caption box when the active search term changes.
onCaptionHighlightChange(() => {
  for (const cell of visibleCells.values()) {
    const ta = cell.querySelector('.thumb-caption-input');
    const bd = cell.querySelector('.thumb-caption-backdrop');
    if (ta && bd) renderCaptionHighlight(ta, bd);
  }
});

export function syncVisibleCaptionInputsFromState() {
  for (const cell of visibleCells.values()) {
    const ta = cell.querySelector('.thumb-caption-input');
    if (!ta) continue;
    if (document.activeElement === ta) continue;
    const idx = +cell.dataset.index;
    if (Number.isNaN(idx)) continue;
    const e = entries[idx];
    if (!e) continue;
    const capPath = e.isTriplet ? (e.slots?.target?.path || '') : e.path;
    const next = capPath ? getCaptionForPath(capPath) : '';
    if (ta.value !== next) {
      ta.value = next;
      const bd = cell.querySelector('.thumb-caption-backdrop');
      if (bd) renderCaptionHighlight(ta, bd);
    }
  }
}

export function fullReset() {
  for (const [, el] of visibleCells) el.remove();
  visibleCells.clear();
  lastRenderStart = -1;
  lastRenderEnd = -1;
  calcColumns();
  updateSpacer();
  scheduleRender();
}

/**
 * Remove entries by file path without re-scanning the folder.
 * Splices entries, re-indexes thumbPaths / thumbDims / selectedIndices,
 * and re-renders the grid in-place.
 */
export function removeEntriesByPaths(pathsToRemove) {
  const removeSet = new Set(pathsToRemove);
  const oldLen = entries.length;
  if (oldLen === 0 || removeSet.size === 0) return;

  const keepIndices = [];
  for (let i = 0; i < oldLen; i++) {
    if (!removeSet.has(entries[i].path)) keepIndices.push(i);
  }
  if (keepIndices.length === oldLen) return;

  const newEntries = keepIndices.map((i) => entries[i]);
  const newThumbs = new Map();
  const newDims = new Map();
  for (let newIdx = 0; newIdx < keepIndices.length; newIdx++) {
    const oldIdx = keepIndices[newIdx];
    if (thumbPaths.has(oldIdx)) newThumbs.set(newIdx, thumbPaths.get(oldIdx));
    if (thumbDims.has(oldIdx)) newDims.set(newIdx, thumbDims.get(oldIdx));
  }

  entries.length = 0;
  for (const e of newEntries) entries.push(e);
  thumbPaths.clear();
  for (const [k, v] of newThumbs) thumbPaths.set(k, v);
  thumbDims.clear();
  for (const [k, v] of newDims) thumbDims.set(k, v);

  selectedIndices.clear();

  fullReset();
}

/**
 * Remove Edit Dataset triplets by index without rescanning all 3 folders.
 * Re-indexes remaining triplets and updates path/slot lookup caches in place.
 */
export function removeTripletEntriesByIndices(indicesToRemove) {
  const removeSet = new Set(indicesToRemove);
  const oldLen = entries.length;
  if (oldLen === 0 || removeSet.size === 0) return;

  const remaining = [];
  const remainingPaths = new Set();
  const removedPaths = new Set();

  for (let i = 0; i < oldLen; i += 1) {
    const entry = entries[i];
    const targetSet = removeSet.has(i) ? removedPaths : remainingPaths;
    if (entry?.slots) {
      for (const slot of EDIT_DATASET_SLOTS) {
        const p = entry.slots[slot]?.path;
        if (p) targetSet.add(p);
      }
    }
    if (!removeSet.has(i)) {
      remaining.push(entry);
    }
  }

  if (remaining.length === oldLen) return;

  for (const p of removedPaths) {
    if (!remainingPaths.has(p)) {
      thumbPathsByPath.delete(p);
      thumbDimsByPath.delete(p);
      editDatasetLoadedPaths.delete(p);
    }
  }

  entries.length = 0;
  tripletSlotIndexByPath.clear();
  let incompleteCount = 0;

  for (let i = 0; i < remaining.length; i += 1) {
    const t = remaining[i];
    t.index = i;
    entries.push(t);
    if (!t.complete) incompleteCount += 1;
    if (t.slots) {
      for (const slot of EDIT_DATASET_SLOTS) {
        const p = t.slots[slot]?.path;
        if (!p) continue;
        let list = tripletSlotIndexByPath.get(p);
        if (!list) {
          list = [];
          tripletSlotIndexByPath.set(p, list);
        }
        list.push({ tripletIndex: i, slot });
      }
    }
  }

  setEditDatasetTotalImages(remainingPaths.size);
  setEditDatasetIncompleteCount(incompleteCount);
  selectedIndices.clear();
  fullReset();
}

export function resetRenderState() {
  lastRenderStart = -1;
  lastRenderEnd = -1;
  lastContainerWidth = 0;
}

export const resizeObserver = new ResizeObserver(() => {
  calcColumns();
  relayoutGridViewport();
});

let scrollTick = false;
export function onScroll() {
  if (!scrollTick) {
    scrollTick = true;
    requestAnimationFrame(() => {
      scrollTick = false;
      renderCells();
    });
  }
}

function isCaptionTextareaFocused() {
  return document.activeElement?.classList?.contains('thumb-caption-input') ?? false;
}

gridContainer.addEventListener(
  'wheel',
  (e) => {
    if (!isCaptionTextareaFocused()) return;
    if (e.target === document.activeElement) return;
    document.activeElement.blur();
  },
  { capture: true, passive: true }
);

let bookmarkListeners = [];

export function onBookmarkChanged(fn) {
  bookmarkListeners.push(fn);
}

export function notifyBookmarkListeners() {
  for (const fn of bookmarkListeners) fn();
}

gridContainer.addEventListener('click', (e) => {
  const bookmarkBtn = e.target.closest('.thumb-bookmark-btn');
  if (!bookmarkBtn) return;
  const cell = bookmarkBtn.closest('.thumb-cell');
  if (!cell) return;
  const index = +cell.dataset.index;
  if (Number.isNaN(index)) return;
  const entry = entries[index];
  if (!entry?.path) return;
  e.preventDefault();
  e.stopPropagation();
  toggleBookmark(entry.path);
  syncCellBookmarkStyle(cell);
  for (const fn of bookmarkListeners) fn();
});
