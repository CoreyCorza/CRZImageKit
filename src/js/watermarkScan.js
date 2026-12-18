import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import '../css/watermark.css';
import {
  entries,
  selectedIndices,
  interactionMode,
  currentFolder,
  thumbPathsByPath,
  setVerifyFlagged,
  clearVerifyFlagged,
  clearAllVerifyFlags,
  verifyFlaggedPaths,
  verifyReasons,
} from './state.js';
import { refreshVisibleVerifyFlags } from './grid.js';
import { openWatermarkReview } from './watermarkReview.js';

const THRESHOLD_KEY = 'crz-imagekit-watermark-threshold';
const WATERMARK_REASON = 'Watermark detected';

// Shared map of detected watermark boxes per image path so Image Preview and
// Watermark Review can overlay boxes and auto-clean.
const sharedDetected = new Map(); // path -> { count, boxes, width, height }
let activeSyncUI = null;

export function getDetectedWatermarkBoxes(path) {
  if (!path) return null;
  const info = sharedDetected.get(path);
  if (!info || !Array.isArray(info.boxes) || info.boxes.length === 0) return null;
  return info;
}

export function markWatermarkCleaned(path) {
  if (!path) return;
  const previous = verifyReasons.get(path);
  if (previous?.includes(WATERMARK_REASON)) {
    const remaining = previous === WATERMARK_REASON
      ? ''
      : previous
          .split(';')
          .map((s) => s.trim())
          .filter((s) => s && s !== WATERMARK_REASON)
          .join('; ');
    if (remaining) setVerifyFlagged(path, remaining);
    else clearVerifyFlagged(path);
    refreshVisibleVerifyFlags();
  }
  sharedDetected.delete(path);
  activeSyncUI?.();
}

function fileNameFromPath(p) {
  const s = String(p || '').replace(/[/\\]+$/, '');
  const m = s.match(/[^/\\]+$/);
  return m ? m[0] : s;
}

export function initWatermarkScan({ jumpToPath } = {}) {
  const thresholdInput = document.getElementById('watermark-threshold');
  const scanReviewBtn = document.getElementById('watermark-scan-review-btn');
  const scanBtn = document.getElementById('watermark-scan-btn');
  const cleanBtn = document.getElementById('watermark-clean-btn');
  const cancelBtn = document.getElementById('watermark-cancel-btn');
  const clearFlagsBtn = document.getElementById('watermark-clear-flags-btn');
  const status = document.getElementById('watermark-status');
  const resultsGrid = document.getElementById('watermark-results-grid');
  const resultsEmpty = document.getElementById('watermark-results-empty');
  const resultsCount = document.getElementById('watermark-results-count');
  if (!scanBtn) return null;

  let cancelled = false;
  let running = false;
  let cleaning = false;
  let scannedFolder = null;
  let hasScanned = false;

  function thumbSrc(path) {
    return convertFileSrc(thumbPathsByPath.get(path) || path);
  }

  function makeThumbButton(path, regionCount) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wm-thumb-btn';
    btn.dataset.path = path;
    const img = document.createElement('img');
    img.className = 'wm-thumb-img';
    img.src = thumbSrc(path);
    img.alt = fileNameFromPath(path);
    img.loading = 'lazy';
    img.decoding = 'async';
    btn.appendChild(img);
    if (regionCount > 1) {
      const badge = document.createElement('span');
      badge.className = 'wm-thumb-badge';
      badge.textContent = `${regionCount}×`;
      btn.appendChild(badge);
    }
    btn.addEventListener('click', () => {
      jumpToPath?.(path);
    });
    return btn;
  }

  function countCleanableItems() {
    let n = 0;
    for (const info of sharedDetected.values()) {
      if (info?.boxes?.length > 0) n += 1;
    }
    return n;
  }

  function syncButtons() {
    const busy = running || cleaning;
    if (scanReviewBtn) scanReviewBtn.disabled = busy;
    scanBtn.disabled = busy;
    clearFlagsBtn.disabled = busy;
    if (cleanBtn) {
      const n = countCleanableItems();
      cleanBtn.disabled = busy || n === 0;
      cleanBtn.textContent = n > 0 ? `Review Flagged (${n})` : 'Review Flagged';
    }
    cancelBtn.hidden = !busy;
  }

  function syncResultsUI() {
    syncButtons();
    if (!resultsGrid || !resultsEmpty || !resultsCount) return;
    const count = sharedDetected.size;
    resultsCount.textContent = String(count);
    resultsCount.hidden = count === 0;
    resultsGrid.hidden = count === 0;
    resultsEmpty.hidden = count > 0;
    if (count === 0) {
      if (running) {
        resultsEmpty.textContent = 'Scanning…';
      } else if (cleaning) {
        resultsEmpty.textContent = 'Processing with Big-LaMa…';
      } else if (hasScanned) {
        resultsEmpty.textContent = 'No watermarks detected.';
      } else {
        resultsEmpty.textContent = 'Run a scan to list flagged images here.';
      }
    }
  }

  function renderAllThumbs() {
    if (!resultsGrid) return;
    resultsGrid.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const [path, info] of sharedDetected.entries()) {
      frag.appendChild(makeThumbButton(path, info.count));
    }
    resultsGrid.appendChild(frag);
    syncResultsUI();
  }

  activeSyncUI = renderAllThumbs;

  function upsertThumb(path, info) {
    const existed = sharedDetected.has(path);
    sharedDetected.set(path, info);
    if (!resultsGrid) return;
    if (existed) {
      renderAllThumbs();
      return;
    }
    resultsGrid.appendChild(makeThumbButton(path, info.count));
    syncResultsUI();
  }

  function removeThumb(path) {
    if (!sharedDetected.delete(path)) return;
    renderAllThumbs();
  }

  function pruneDeletedOrChangedFolder() {
    if (scannedFolder && currentFolder && scannedFolder !== currentFolder) {
      sharedDetected.clear();
      scannedFolder = currentFolder;
      hasScanned = false;
      renderAllThumbs();
      return;
    }
    if (sharedDetected.size === 0) {
      syncResultsUI();
      return;
    }
    const existing = new Set(entries.map((e) => e.path));
    let changed = false;
    for (const path of [...sharedDetected.keys()]) {
      if (!existing.has(path)) {
        sharedDetected.delete(path);
        changed = true;
      }
    }
    if (changed) renderAllThumbs();
    else syncResultsUI();
  }

  async function runScanPass() {
    const targets = interactionMode === 'select'
      ? [...selectedIndices].sort((a, b) => a - b).map(i => entries[i]).filter(Boolean)
      : [...entries];
    if (!targets.length) {
      status.textContent = interactionMode === 'select' ? 'Select images to scan.' : 'No images loaded.';
      return { ok: false, flagged: 0 };
    }
    const threshold = Number(thresholdInput.value);
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      status.textContent = 'Confidence must be between 0.01 and 1.';
      return { ok: false, flagged: 0 };
    }

    running = true;
    cancelled = false;
    hasScanned = true;
    scannedFolder = currentFolder;
    const paths = targets.map(entry => entry.path);
    const targetPaths = new Set(paths);

    if (interactionMode !== 'select') {
      sharedDetected.clear();
    } else {
      for (const p of targetPaths) sharedDetected.delete(p);
    }
    renderAllThumbs();

    const headerDot = document.getElementById('header-watermarks-dot');
    if (headerDot) headerDot.hidden = false;
    let completed = 0;
    let flagged = 0;
    let errors = 0;
    let backend = '';
    status.textContent = `Scanning 0/${paths.length} images for watermarks...`;
    let unlisten;
    try {
      unlisten = await listen('watermark-scan-progress', event => {
        const result = event.payload;
        if (!result || !targetPaths.has(result.path)) return;
        if (result.backend && result.backend !== backend) {
          backend = result.backend;
        }
        completed += 1;
        if (result.error) {
          errors += 1;
        } else if (result.count > 0) {
          flagged += 1;
          const previous = verifyReasons.get(result.path);
          if (!previous?.includes(WATERMARK_REASON)) {
            setVerifyFlagged(result.path, previous ? `${previous}; ${WATERMARK_REASON}` : WATERMARK_REASON);
          }
          const boxes = Array.isArray(result.boxes) ? result.boxes : [];
          upsertThumb(result.path, {
            count: result.count,
            boxes,
            width: Number(result.width || 0),
            height: Number(result.height || 0),
          });
        } else {
          const previous = verifyReasons.get(result.path);
          if (previous?.includes(WATERMARK_REASON)) {
            const remaining = previous === WATERMARK_REASON
              ? '' : previous.replace(`; ${WATERMARK_REASON}`, '');
            if (remaining) setVerifyFlagged(result.path, remaining);
            else clearVerifyFlagged(result.path);
          }
          removeThumb(result.path);
        }
        refreshVisibleVerifyFlags();
        status.textContent = `Scanning ${completed}/${paths.length} — ${flagged} watermark flag${flagged === 1 ? '' : 's'}`;
      });
      await invoke('scan_watermarks', { paths, threshold });
      status.textContent = `${cancelled ? 'Scan cancelled' : 'Watermark scan done'}: ${flagged} flagged / ${completed} checked${errors ? `, ${errors} errors` : ''}${backend ? ` (${backend})` : ''}.`;
      window.dispatchEvent(new CustomEvent('watermarks-updated'));
      return { ok: !cancelled, flagged };
    } catch (error) {
      status.textContent = `Watermark scan failed: ${String(error)}`;
      return { ok: false, flagged: 0 };
    } finally {
      unlisten?.();
      running = false;
      syncResultsUI();
      if (headerDot) headerDot.hidden = true;
    }
  }

  async function runDraftCleanAndOpenReview() {
    pruneDeletedOrChangedFolder();
    const items = [];
    for (const [path, info] of sharedDetected.entries()) {
      if (info?.boxes?.length > 0) {
        items.push({ path, boxes: info.boxes });
      }
    }
    if (!items.length) {
      status.textContent = 'No flagged watermarks to review.';
      return;
    }

    cleaning = true;
    cancelled = false;
    syncResultsUI();
    const headerDot = document.getElementById('header-watermarks-dot');
    if (headerDot) headerDot.hidden = false;
    status.textContent = `Processing 0/${items.length} with Big-LaMa…`;

    let unlisten;
    try {
      unlisten = await listen('watermark-clean-progress', (event) => {
        const p = event.payload;
        if (!p) return;
        const bNote = p.backend ? ` (${p.backend})` : '';
        status.textContent = `Processing ${p.done}/${p.total} with Big-LaMa${bNote}…`;
      });

      const summary = await invoke('clean_watermarks_batch', {
        items,
        draftOnly: true,
      });

      const prepared = Array.isArray(summary?.prepared) ? summary.prepared : [];
      const backend = summary?.backend ? ` (${summary.backend})` : '';
      if (summary?.cancelled || cancelled) {
        for (const row of prepared) {
          if (row?.path) invoke('discard_inpaint_draft', { path: row.path }).catch(() => {});
        }
        status.textContent = 'Watermark processing cancelled.';
        return;
      }

      if (prepared.length === 0) {
        status.textContent = `No images processed${summary?.errors ? ` (${summary.errors} errors)` : ''}.`;
        return;
      }

      const reviewItems = prepared.map((row) => {
        const meta = sharedDetected.get(row.path);
        return {
          path: row.path,
          draftPath: row.draft_path,
          boxes: row.boxes || meta?.boxes || [],
          width: meta?.width || 0,
          height: meta?.height || 0,
        };
      });

      status.textContent = `Ready to review ${reviewItems.length} image${reviewItems.length === 1 ? '' : 's'}${backend}.`;

      // Hide the header popover so the review modal has a clean backdrop
      document.getElementById('watermarks-popover')?.classList.remove('visible');

      openWatermarkReview(reviewItems, {
        onResolved: (resolvedPath, action) => {
          if (action !== 'flagged') {
            markWatermarkCleaned(resolvedPath);
            window.dispatchEvent(new CustomEvent('watermarks-updated'));
          }
        },
        onClose: ({ kept, discarded, flagged, deleted, remaining }) => {
          const parts = [];
          if (kept) parts.push(`${kept} kept`);
          if (discarded) parts.push(`${discarded} discarded`);
          if (flagged) parts.push(`${flagged} flagged`);
          if (deleted) parts.push(`${deleted} deleted`);
          if (remaining) parts.push(`${remaining} skipped`);
          status.textContent = parts.length
            ? `Review done: ${parts.join(', ')}.`
            : 'Review closed.';
          pruneDeletedOrChangedFolder();
        },
      });
    } catch (error) {
      status.textContent = `Processing failed: ${String(error)}`;
    } finally {
      unlisten?.();
      cleaning = false;
      syncResultsUI();
      if (headerDot) headerDot.hidden = true;
    }
  }

  thresholdInput.value = localStorage.getItem(THRESHOLD_KEY) || '0.5';
  thresholdInput.addEventListener('change', () => {
    localStorage.setItem(THRESHOLD_KEY, thresholdInput.value);
  });

  clearFlagsBtn.addEventListener('click', () => {
    const count = verifyFlaggedPaths.size;
    clearAllVerifyFlags();
    refreshVisibleVerifyFlags();
    sharedDetected.clear();
    hasScanned = false;
    renderAllThumbs();
    status.textContent = `Cleared ${count} flag${count === 1 ? '' : 's'}.`;
    window.dispatchEvent(new CustomEvent('watermarks-updated'));
  });

  scanBtn.addEventListener('click', async () => {
    if (running || cleaning) return;
    await runScanPass();
  });

  scanReviewBtn?.addEventListener('click', async () => {
    if (running || cleaning) return;
    const scanResult = await runScanPass();
    if (!scanResult.ok || cancelled) return;
    if (countCleanableItems() === 0) return;
    await runDraftCleanAndOpenReview();
  });

  cleanBtn?.addEventListener('click', async () => {
    if (running || cleaning) return;
    await runDraftCleanAndOpenReview();
  });

  cancelBtn.addEventListener('click', async () => {
    cancelled = true;
    cancelBtn.disabled = true;
    try {
      if (running) await invoke('cancel_watermark_scan');
      if (cleaning) await invoke('cancel_watermark_clean');
    } finally {
      cancelBtn.disabled = false;
    }
  });

  syncResultsUI();

  return {
    onPopoverOpen: () => {
      pruneDeletedOrChangedFolder();
    },
  };
}
