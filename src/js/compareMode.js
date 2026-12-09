/**
 * Toolbar control: choose how many folder “slots” the UI tracks (1–3). Drives how many open-folder buttons appear.
 */

import { renderToolbarFolderOpenButtons } from './toolbarFolderSlots.js';
import { setDatasetInspectionMode } from './datasetInspection.js';
import { currentFolder } from './state.js';
import { loadFolder, invalidateFolderLoad } from './folder.js';

const STORAGE_KEY = 'imagekit-toolbar-folder-slot-count';
const btnCompare = document.getElementById('btn-compare');
const dropdown = document.getElementById('compare-dropdown');

let selectedSlotCount = 1;

function parseStoredCount(raw) {
  const n = raw != null ? parseInt(String(raw), 10) : 1;
  return n === 2 || n === 3 ? n : 1;
}

/** @returns {1 | 2 | 3} */
export function getToolbarFolderSlotCount() {
  return /** @type {1 | 2 | 3} */ (selectedSlotCount);
}

function syncDropdownSelection() {
  if (!dropdown) return;
  dropdown.querySelectorAll('.compare-dropdown-item').forEach((item) => {
    item.classList.toggle('selected', +item.dataset.count === selectedSlotCount);
  });
}

function applyFolderSlotCount(count) {
  invalidateFolderLoad();
  selectedSlotCount = count;
  try {
    localStorage.setItem(STORAGE_KEY, String(count));
  } catch {
    /* ignore quota */
  }
  syncDropdownSelection();
  renderToolbarFolderOpenButtons(selectedSlotCount);
  setDatasetInspectionMode(selectedSlotCount);
  if (count === 1 && currentFolder) loadFolder(currentFolder);
}

export function initCompareMode() {
  try {
    selectedSlotCount = parseStoredCount(localStorage.getItem(STORAGE_KEY));
  } catch {
    selectedSlotCount = 1;
  }
  syncDropdownSelection();
  renderToolbarFolderOpenButtons(selectedSlotCount);
  setDatasetInspectionMode(selectedSlotCount);

  if (!btnCompare || !dropdown) return;

  btnCompare.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !dropdown.classList.contains('open');
    dropdown.classList.toggle('open', open);
    if (open) {
      const rect = btnCompare.getBoundingClientRect();
      dropdown.style.left = `${rect.left}px`;
      dropdown.style.top = `${rect.bottom + 4}px`;
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#compare-dropdown') && !e.target.closest('#btn-compare')) {
      dropdown.classList.remove('open');
    }
  });

  dropdown.addEventListener('click', (e) => {
    e.stopPropagation();
    const item = e.target.closest?.('.compare-dropdown-item');
    if (!item || !dropdown.contains(item)) return;
    let count = parseInt(item.dataset.count, 10);
    if (!Number.isFinite(count) || count < 1 || count > 3) count = 1;
    applyFolderSlotCount(count);
    dropdown.classList.remove('open');
  });
}
