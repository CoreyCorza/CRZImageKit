import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  entries, selectedIndices, interactionMode,
  setVerifyFlagged, clearVerifyFlagged, clearAllVerifyFlags,
  verifyFlaggedPaths, verifyReasons,
} from './state.js';
import { refreshVisibleVerifyFlags } from './grid.js';

const THRESHOLD_KEY = 'crz-imagekit-watermark-threshold';
const WATERMARK_REASON = 'Watermark detected';

export function initWatermarkScan() {
  const thresholdInput = document.getElementById('watermark-threshold');
  const scanBtn = document.getElementById('watermark-scan-btn');
  const cancelBtn = document.getElementById('watermark-cancel-btn');
  const clearFlagsBtn = document.getElementById('watermark-clear-flags-btn');
  const status = document.getElementById('watermark-status');
  const log = document.getElementById('watermark-log');
  if (!scanBtn) return;

  function appendLog(message) {
    log.textContent += `${message}\n`;
    log.scrollTop = log.scrollHeight;
  }

  let cancelled = false;
  let running = false;

  thresholdInput.value = localStorage.getItem(THRESHOLD_KEY) || '0.5';
  thresholdInput.addEventListener('change', () => {
    localStorage.setItem(THRESHOLD_KEY, thresholdInput.value);
  });

  clearFlagsBtn.addEventListener('click', () => {
    const count = verifyFlaggedPaths.size;
    clearAllVerifyFlags();
    refreshVisibleVerifyFlags();
    status.textContent = `Cleared ${count} flag${count === 1 ? '' : 's'}.`;
    appendLog(status.textContent);
  });

  scanBtn.addEventListener('click', async () => {
    if (running) return;
    const targets = interactionMode === 'select'
      ? [...selectedIndices].sort((a, b) => a - b).map(i => entries[i]).filter(Boolean)
      : [...entries];
    if (!targets.length) {
      status.textContent = interactionMode === 'select' ? 'Select images to scan.' : 'No images loaded.';
      return;
    }
    const threshold = Number(thresholdInput.value);
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      status.textContent = 'Confidence must be between 0.01 and 1.';
      return;
    }

    running = true;
    cancelled = false;
    const headerDot = document.getElementById('header-watermarks-dot');
    if (headerDot) headerDot.hidden = false;
    scanBtn.disabled = true;
    clearFlagsBtn.disabled = true;
    cancelBtn.hidden = false;
    let completed = 0;
    let flagged = 0;
    let errors = 0;
    let backend = '';
    const paths = targets.map(entry => entry.path);
    const targetPaths = new Set(paths);
    status.textContent = `Scanning 0/${paths.length} images for watermarks...`;
    appendLog(`--- Watermark scan started (${paths.length} images, confidence ${threshold}) ---`);
    let unlisten;
    try {
      unlisten = await listen('watermark-scan-progress', event => {
        const result = event.payload;
        if (!result || !targetPaths.has(result.path)) return;
        if (result.backend && result.backend !== backend) {
          backend = result.backend;
          appendLog(`Detector: ${backend === 'GPU' ? 'GPU (DirectML)' : 'CPU'}`);
        }
        completed += 1;
        if (result.error) {
          errors += 1;
          appendLog(`${result.path} — ${result.error}`);
        } else if (result.count > 0) {
          flagged += 1;
          const previous = verifyReasons.get(result.path);
          if (!previous?.includes(WATERMARK_REASON)) {
            setVerifyFlagged(result.path, previous ? `${previous}; ${WATERMARK_REASON}` : WATERMARK_REASON);
          }
          appendLog(`${result.path} — watermark detected (${result.count} region${result.count === 1 ? '' : 's'})`);
        } else {
          const previous = verifyReasons.get(result.path);
          if (previous?.includes(WATERMARK_REASON)) {
            const remaining = previous === WATERMARK_REASON
              ? '' : previous.replace(`; ${WATERMARK_REASON}`, '');
            if (remaining) setVerifyFlagged(result.path, remaining);
            else clearVerifyFlagged(result.path);
          }
        }
        refreshVisibleVerifyFlags();
        status.textContent = `Scanning ${completed}/${paths.length} — ${flagged} watermark flag${flagged === 1 ? '' : 's'}`;
      });
      await invoke('scan_watermarks', { paths, threshold });
      status.textContent = `${cancelled ? 'Scan cancelled' : 'Watermark scan done'}: ${flagged} flagged / ${completed} checked${errors ? `, ${errors} errors` : ''}${backend ? ` (${backend})` : ''}.`;
      appendLog(status.textContent);
    } catch (error) {
      status.textContent = `Watermark scan failed: ${String(error)}`;
      appendLog(status.textContent);
    } finally {
      unlisten?.();
      running = false;
      const headerDot = document.getElementById('header-watermarks-dot');
      if (headerDot) headerDot.hidden = true;
      scanBtn.disabled = false;
      clearFlagsBtn.disabled = false;
      cancelBtn.hidden = true;
    }
  });
  cancelBtn.addEventListener('click', async () => {
    cancelled = true;
    cancelBtn.disabled = true;
    try { await invoke('cancel_watermark_scan'); }
    finally { cancelBtn.disabled = false; }
  });
}
