import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { resolveThumbnailIndex } from './thumbnailIdentity.js';
import { open } from '@tauri-apps/plugin-dialog';
import { isDatasetInspection, loadDatasetSlot, refreshDatasetInspection } from './datasetInspection.js';
import {
  entries, thumbPaths, thumbDims, currentScanId, currentFolder, highResThumbs,
  setEntries, setCurrentScanId, setCurrentFolder,
  folderPathEl, imageCountEl, emptyState, btnGroup,
  gridContainer, gridSpacer, gridViewport, selectedIndices,
  replaceSidecarCaptionsFromDisk,
  markCaptionsSaved,
} from './state.js';
import { visibleCells, loadThumbIntoCell, fullReset, resetRenderState, refreshVisibleBookmarkStyles } from './grid.js';
import { refreshBookmarkPanel } from './sidePanelContent.js';
import {
  setMorseProgress,
  showMorseProgress,
  hideMorseProgress,
} from './morseProgressBar.js';

export async function loadSidecarCaptionsForCurrentFolder() {
  if (!currentFolder || entries.length === 0) return;
  try {
    const folder = currentFolder;
    const map = await invoke('load_caption_sidecars', { folder });
    if (folder !== currentFolder) return;
    if (map && typeof map === 'object') {
      replaceSidecarCaptionsFromDisk(currentFolder, map);
    }
  } catch (e) {
    console.error('load_caption_sidecars', e);
  }
}

function updateProgress() {
  const loaded = thumbPaths.size;
  const total = entries.length;
  if (total === 0) return;

  const pct = (loaded / total) * 100;
  setMorseProgress(pct);
  if (pct >= 100) {
    const scanId = currentScanId;
    setTimeout(() => { if (currentScanId === scanId) hideProgress(); }, 300);
  }

  imageCountEl.textContent = loaded < total
    ? `${loaded} / ${total}`
    : `${total} images`;
}

function showProgress() {
  showMorseProgress();
}

function hideProgress() {
  hideMorseProgress();
}

let folderRequest = 0;
let rebuildPending = false;

export function invalidateFolderLoad() {
  folderRequest++;
  setCurrentScanId(-1);
}

function finishRebuild() {
  rebuildPending = false;
  const button = document.getElementById('btn-rebuild-thumbnails');
  button.disabled = !currentFolder;
  button.setAttribute('aria-busy', 'false');
  button.setAttribute('aria-label', 'Rebuild thumbnails');
  button.dataset.tooltip = 'Rebuild thumbnails';
}

export async function rebuildThumbnails() {
  if (!currentFolder || rebuildPending) return;
  rebuildPending = true;
  const button = document.getElementById('btn-rebuild-thumbnails');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.setAttribute('aria-label', 'Rebuilding thumbnails...');
  button.dataset.tooltip = 'Rebuilding thumbnails...';
  await refreshFolder({ forceThumbnails: true });
}

export async function loadFolder(folder, { onEntriesLoaded, forceThumbnails = false } = {}) {
  if (isDatasetInspection()) return;
  const request = ++folderRequest;
  const savedScroll = forceThumbnails ? gridContainer.scrollTop : 0;
  const savedSelection = forceThumbnails
    ? new Set([...selectedIndices].map((i) => entries[i]?.path)) : new Set();
  // Flush an active caption edit before replacing gallery cells.
  if (gridViewport.contains(document.activeElement)) document.activeElement.blur();
  setCurrentScanId(-1);
  if (!forceThumbnails) finishRebuild();
  await invoke('cancel_scan');
  if (request !== folderRequest) return;

  setEntries([]);
  selectedIndices.clear();
  thumbPaths.clear();
  thumbDims.clear();

  for (const [, el] of visibleCells) el.remove();
  visibleCells.clear();
  resetRenderState();
  gridViewport.innerHTML = '';
  gridSpacer.style.height = '0px';
  gridContainer.scrollTop = 0;

  markCaptionsSaved();
  setCurrentScanId(-1);
  setCurrentFolder(folder);
  if (!forceThumbnails) finishRebuild();
  folderPathEl.textContent = folder;
  imageCountEl.textContent = 'scanning...';
  imageCountEl.classList.add('visible');
  emptyState.classList.add('hidden');
  btnGroup.classList.add('has-refresh');
  showProgress();

  try {
    const result = await invoke('scan_folder', { folder });
    if (request !== folderRequest) return;
    setEntries(result.entries);
    if (forceThumbnails) {
      entries.forEach((entry, index) => {
        if (savedSelection.has(entry.path)) selectedIndices.add(index);
      });
    }
    setCurrentScanId(result.scan_id);
    await invoke('start_thumbnails', {
      scanId: result.scan_id, entries: result.entries,
      highRes: highResThumbs, force: forceThumbnails,
    });
    if (request !== folderRequest) return;

    if (entries.length === 0) {
      imageCountEl.classList.remove('visible');
      emptyState.classList.remove('hidden');
      emptyState.querySelector('.empty-state-text').textContent = 'No images found in this folder';
      hideProgress();
      finishRebuild();
      return;
    }

    updateProgress();
    onEntriesLoaded?.();
    await loadSidecarCaptionsForCurrentFolder();
    if (request !== folderRequest) return;
    fullReset();
    if (forceThumbnails) gridContainer.scrollTop = savedScroll;
    refreshVisibleBookmarkStyles();
    refreshBookmarkPanel();
  } catch (err) {
    if (request !== folderRequest) return;
    finishRebuild();
    console.error('scan_folder error:', err);
    imageCountEl.textContent = 'Error';
    hideProgress();
  }
}

export async function openFolderForSlot(slotIndex = 0) {
  const selected = await open({ directory: true, multiple: false });
  if (!selected) return;
  if (isDatasetInspection()) return loadDatasetSlot(slotIndex, selected);
  await loadFolder(selected);
}

/** Makes the toolbar path editable: paste a folder path, press Enter to load it. */
export function initFolderPathEdit() {
  const el = folderPathEl;
  if (!el) return;
  el.setAttribute('contenteditable', 'plaintext-only');
  el.setAttribute('spellcheck', 'false');
  el.setAttribute('title', 'Paste a folder path and press Enter to load it');

  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const path = (el.textContent || '')
        .replace(/[\r\n]+/g, '')
        .trim()
        .replace(/^["']+|["']+$/g, '') // tolerate a path copied with quotes
        .trim();
      el.blur();
      if (path && path !== currentFolder) {
        loadFolder(path).catch((err) => console.error('loadFolder', err));
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      el.textContent = currentFolder || '';
      el.blur();
    }
  });

  // If the edit isn't committed with Enter, revert the display to the real path.
  el.addEventListener('blur', () => {
    el.textContent = currentFolder || '';
  });
}

export async function openFolder() {
  await openFolderForSlot(0);
}

export async function refreshFolder(options) {
  if (isDatasetInspection()) return refreshDatasetInspection();
  if (!currentFolder) return;
  await loadFolder(currentFolder, options ?? {});
}

export async function setupListeners() {
  await listen('thumbnail-ready', (event) => {
    const { thumb_path, width, height } = event.payload;
    const index = resolveThumbnailIndex(event.payload, currentScanId, entries);
    if (index === -1) return;

    thumbPaths.set(index, thumb_path);
    thumbDims.set(index, { width, height });

    const existing = visibleCells.get(index);
    if (existing) {
      loadThumbIntoCell(existing, thumb_path, index);
    }

    updateProgress();
  });

  await listen('scan-complete', (event) => {
    const { scan_id } = event.payload;
    if (scan_id !== currentScanId) return;
    const failed = [...thumbPaths.values()].filter((path) => !path).length;
    if (failed) imageCountEl.textContent = `${entries.length} images (${failed} thumbnail errors)`;
    hideProgress();
    finishRebuild();
  });
}

/**
 * Rescan entries from disk without regenerating thumbnails.
 * Remaps existing thumb cache to new indices via a caller-provided mapping function.
 * Used after rename/convert to avoid a full scan_folder + thumbnail rebuild.
 */
export async function softRescan({ buildThumbMapping, onEntriesLoaded } = {}) {
  const request = ++folderRequest;
  setCurrentScanId(-1);
  finishRebuild();
  await invoke('cancel_scan');

  const oldThumbPaths = new Map(thumbPaths);
  const oldThumbDims = new Map(thumbDims);

  const result = await invoke('rescan_entries_only', { folder: currentFolder });
  if (request !== folderRequest) return;
  const newEntries = result.entries;
  const oldEntries = [...entries];

  setEntries(newEntries);
  setCurrentScanId(result.scan_id);

  thumbPaths.clear();
  thumbDims.clear();

  if (buildThumbMapping) {
    const mapping = buildThumbMapping(oldEntries, newEntries);
    for (const [newIdx, oldIdx] of mapping) {
      if (oldThumbPaths.has(oldIdx)) {
        thumbPaths.set(newIdx, oldThumbPaths.get(oldIdx));
      }
      if (oldThumbDims.has(oldIdx)) {
        thumbDims.set(newIdx, oldThumbDims.get(oldIdx));
      }
    }
  }

  onEntriesLoaded?.();

  if (entries.length === 0) {
    imageCountEl.classList.remove('visible');
    emptyState.classList.remove('hidden');
    emptyState.querySelector('.empty-state-text').textContent = 'No images found in this folder';
    return;
  }

  imageCountEl.textContent = `${newEntries.length} images`;
  await loadSidecarCaptionsForCurrentFolder();
  fullReset();
  refreshVisibleBookmarkStyles();
  refreshBookmarkPanel();
}
