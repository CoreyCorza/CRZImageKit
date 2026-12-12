import {
  entries,
  setCaptionMode, captionMode,
  btnCaption,
  gridContainer,
  isEditDatasetActive,
  editDatasetIncompleteCount,
} from './state.js';
import { relayoutAfterCaptionModeToggle, syncVisibleCaptionInputsFromState } from './grid.js';
import { loadSidecarCaptionsForCurrentFolder } from './folder.js';
import { syncCaptionToolpanel } from './toolpanel.js';

function syncCaptionButton() {
  if (!btnCaption) return;
  const on = captionMode;
  btnCaption.classList.toggle('active', on);
  btnCaption.setAttribute('aria-pressed', on ? 'true' : 'false');
  btnCaption.setAttribute('aria-label', on ? 'Image captions: on' : 'Image captions: off');
  gridContainer.classList.toggle('grid-container--caption-mode', on);
  syncCaptionToolpanel();
}

export function initCaptionToggle() {
  syncCaptionButton();
  btnCaption?.addEventListener('click', async () => {
    const turningOn = !captionMode;
    setCaptionMode(!captionMode);
    syncCaptionButton();
    if (turningOn) {
      await loadSidecarCaptionsForCurrentFolder();
      syncVisibleCaptionInputsFromState();
    }
    relayoutAfterCaptionModeToggle();
  });
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

export function buildStatsContent(popoverEl) {
  if (entries.length === 0) {
    popoverEl.innerHTML = '<div class="popover-row"><span class="popover-row-label">No images loaded</span></div>';
    return;
  }

  if (isEditDatasetActive()) {
    let totalBytes = 0;
    let totalImages = 0;
    let missingSlots = 0;
    for (const e of entries) {
      totalBytes += e.size_bytes || 0;
      if (e.slots) {
        for (const s of ['control1', 'control2', 'target']) {
          if (e.slots[s]) totalImages += 1;
          else missingSlots += 1;
        }
      }
    }
    const complete = entries.length - editDatasetIncompleteCount;
    let html = '<div class="popover-title">Edit Dataset Stats</div>';
    html += '<div class="popover-row"><span class="popover-row-label">Triplets</span><span class="popover-row-value">' + entries.length.toLocaleString() + '</span></div>';
    html += '<div class="popover-row"><span class="popover-row-label">Complete</span><span class="popover-row-value">' + complete.toLocaleString() + '</span></div>';
    html += '<div class="popover-row"><span class="popover-row-label">Missing images</span><span class="popover-row-value">' + missingSlots.toLocaleString() + '</span></div>';
    html += '<div class="popover-row"><span class="popover-row-label">Total files</span><span class="popover-row-value">' + totalImages.toLocaleString() + '</span></div>';
    html += '<div class="popover-row"><span class="popover-row-label">Total size</span><span class="popover-row-value">' + formatBytes(totalBytes) + '</span></div>';
    popoverEl.innerHTML = html;
    return;
  }

  const extMap = new Map();
  let totalBytes = 0;

  for (const e of entries) {
    totalBytes += e.size_bytes;
    const ext = (e.filename.split('.').pop() || '').toLowerCase();
    extMap.set(ext, (extMap.get(ext) || 0) + 1);
  }

  const sorted = [...extMap.entries()].sort((a, b) => b[1] - a[1]);
  const maxCount = sorted[0]?.[1] || 1;

  let html = '<div class="popover-title">Folder Stats</div>';

  html += '<div class="popover-row"><span class="popover-row-label">Images</span><span class="popover-row-value">' + entries.length.toLocaleString() + '</span></div>';
  html += '<div class="popover-row"><span class="popover-row-label">Total size</span><span class="popover-row-value">' + formatBytes(totalBytes) + '</span></div>';

  if (entries.length > 0) {
    const sizes = entries.map(e => e.size_bytes).filter(s => s > 0);
    if (sizes.length > 0) {
      const avg = sizes.reduce((a, b) => a + b, 0) / sizes.length;
      html += '<div class="popover-row"><span class="popover-row-label">Avg size</span><span class="popover-row-value">' + formatBytes(avg) + '</span></div>';
    }
  }

  html += '<div class="popover-divider"></div>';

  for (const [ext, count] of sorted) {
    const pct = (count / maxCount) * 100;
    html += '<div class="popover-ext">';
    html += '<span class="popover-ext-tag">' + ext + '</span>';
    html += '<div class="popover-ext-bar"><div class="popover-ext-bar-fill" style="width:' + pct + '%"></div></div>';
    html += '<span class="popover-ext-count">' + count + '</span>';
    html += '</div>';
  }

  popoverEl.innerHTML = html;
}
