import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { resolveThumbnailIndex } from './thumbnailIdentity.js';
import { open } from '@tauri-apps/plugin-dialog';
import {
  entries, thumbPaths, thumbDims,
  thumbPathsByPath, thumbDimsByPath, tripletSlotIndexByPath,
  editDatasetLoadedPaths, editDatasetTotalImages, editDatasetIncompleteCount,
  currentScanId, currentFolder, lastSingleFolder, highResThumbs,
  editDatasetEnabled, editDatasetFolders, editDatasetSuffixes,
  isEditDatasetActive, setEditDatasetEnabled, syncActiveGallerySettings,
  setEntries, setCurrentScanId, setCurrentFolder, setLastSingleFolder,
  setEditDatasetTotalImages, setEditDatasetIncompleteCount,
  folderPathEl, imageCountEl, emptyState, btnGroup,
  gridContainer, gridSpacer, gridViewport, selectedIndices,
  replaceSidecarCaptionsFromDisk,
  markCaptionsSaved,
} from './state.js';
import {
  visibleCells, loadThumbIntoCell, loadTripletSlotThumb,
  fullReset, resetRenderState, refreshVisibleBookmarkStyles,
} from './grid.js';
import {
  EDIT_DATASET_SLOTS,
  buildEditDatasetTriplets,
} from './editDatasetMatching.js';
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

function folderBasename(p) {
  if (!p) return '';
  const trimmed = p.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

function formatEditDatasetCount(tripletsCount, incompleteCount, failedThumbs = 0) {
  const base = `${tripletsCount} ${tripletsCount === 1 ? 'triplet' : 'triplets'}`;
  const parts = [base];
  if (incompleteCount > 0) parts.push(`${incompleteCount} missing`);
  if (failedThumbs > 0) parts.push(`${failedThumbs} errors`);
  return parts.join(' \u00b7 ');
}

function updateProgress() {
  if (isEditDatasetActive()) {
    const totalImages = editDatasetTotalImages;
    const loaded = editDatasetLoadedPaths.size;
    if (entries.length === 0) return;

    const pct = totalImages > 0 ? (loaded / totalImages) * 100 : 100;
    setMorseProgress(pct);
    if (pct >= 100) {
      const scanId = currentScanId;
      setTimeout(() => { if (currentScanId === scanId) hideProgress(); }, 300);
    }

    imageCountEl.textContent = loaded < totalImages
      ? `${loaded} / ${totalImages} imgs`
      : formatEditDatasetCount(entries.length, editDatasetIncompleteCount);
    return;
  }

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

function finishRebuild() {
  rebuildPending = false;
  const button = document.getElementById('btn-rebuild-thumbnails');
  button.disabled = !(currentFolder || isEditDatasetActive());
  button.setAttribute('aria-busy', 'false');
  button.setAttribute('aria-label', 'Rebuild thumbnails');
  button.dataset.tooltip = 'Rebuild thumbnails';
}

export async function rebuildThumbnails() {
  if ((!currentFolder && !isEditDatasetActive()) || rebuildPending) return;
  rebuildPending = true;
  const button = document.getElementById('btn-rebuild-thumbnails');
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.setAttribute('aria-label', 'Rebuilding thumbnails...');
  button.dataset.tooltip = 'Rebuilding thumbnails...';
  await refreshFolder({ forceThumbnails: true });
}

function clearGridState() {
  setEntries([]);
  selectedIndices.clear();
  thumbPaths.clear();
  thumbDims.clear();
  thumbPathsByPath.clear();
  thumbDimsByPath.clear();
  tripletSlotIndexByPath.clear();
  editDatasetLoadedPaths.clear();
  setEditDatasetTotalImages(0);
  setEditDatasetIncompleteCount(0);

  for (const [, el] of visibleCells) {
    for (const spin of el.querySelectorAll('.thumb-spinner')) {
      if (spin._stopPulse) spin._stopPulse();
    }
    el.remove();
  }
  visibleCells.clear();
  resetRenderState();
  gridViewport.innerHTML = '';
  gridSpacer.style.height = '0px';
  gridContainer.scrollTop = 0;
}

export async function loadFolder(folder, { onEntriesLoaded, forceThumbnails = false } = {}) {
  if (editDatasetEnabled) {
    setEditDatasetEnabled(false);
    window.dispatchEvent(new CustomEvent('edit-dataset-state-changed'));
  }
  gridContainer.classList.remove('grid-container--edit-dataset');
  if (folderPathEl) {
    folderPathEl.setAttribute('contenteditable', 'plaintext-only');
    folderPathEl.title = 'Paste a folder path and press Enter to load it';
  }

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

  clearGridState();

  markCaptionsSaved();
  setCurrentScanId(-1);
  setCurrentFolder(folder);
  setLastSingleFolder(folder);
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

export async function loadEditDataset({ forceThumbnails = false } = {}) {
  if (!isEditDatasetActive()) return;
  syncActiveGallerySettings();
  const request = ++folderRequest;
  const savedScroll = forceThumbnails ? gridContainer.scrollTop : 0;
  const savedSelection = forceThumbnails
    ? new Set([...selectedIndices].map((i) => entries[i]?.key)) : new Set();

  if (gridViewport.contains(document.activeElement)) document.activeElement.blur();
  setCurrentScanId(-1);
  if (!forceThumbnails) finishRebuild();
  await invoke('cancel_scan');
  if (request !== folderRequest || !isEditDatasetActive()) return;

  clearGridState();
  gridContainer.classList.add('grid-container--edit-dataset');
  markCaptionsSaved();

  const { control1, control2, target } = editDatasetFolders;
  setCurrentFolder(target);
  if (!forceThumbnails) finishRebuild();

  if (folderPathEl) {
    folderPathEl.setAttribute('contenteditable', 'false');
    folderPathEl.textContent = `Edit Dataset: ${folderBasename(control1)} \u00b7 ${folderBasename(control2)} \u00b7 ${folderBasename(target)}`;
    folderPathEl.title = `Control 1: ${control1}\nControl 2: ${control2}\nTarget: ${target}`;
  }
  imageCountEl.textContent = 'scanning...';
  imageCountEl.classList.add('visible');
  emptyState.classList.add('hidden');
  btnGroup.classList.add('has-refresh');
  showProgress();

  try {
    const result = await invoke('scan_edit_dataset_folders', {
      control1,
      control2,
      target,
    });
    if (request !== folderRequest || !isEditDatasetActive()) return;

    const { triplets, flatEntries, stats } = buildEditDatasetTriplets(
      result,
      editDatasetSuffixes,
    );

    setEntries(triplets);
    setEditDatasetTotalImages(flatEntries.length);
    setEditDatasetIncompleteCount(stats.incomplete);

    for (let i = 0; i < triplets.length; i += 1) {
      const t = triplets[i];
      if (forceThumbnails && savedSelection.has(t.key)) {
        selectedIndices.add(i);
      }
      for (const slot of EDIT_DATASET_SLOTS) {
        const slotEntry = t.slots[slot];
        if (!slotEntry?.path) continue;
        let list = tripletSlotIndexByPath.get(slotEntry.path);
        if (!list) {
          list = [];
          tripletSlotIndexByPath.set(slotEntry.path, list);
        }
        list.push({ tripletIndex: i, slot });
      }
    }

    setCurrentScanId(result.scan_id);

    if (triplets.length === 0) {
      imageCountEl.classList.remove('visible');
      emptyState.classList.remove('hidden');
      emptyState.querySelector('.empty-state-text').textContent = 'No images found in the selected Edit Dataset folders';
      hideProgress();
      finishRebuild();
      window.dispatchEvent(new CustomEvent('edit-dataset-loaded', { detail: { stats, error: null } }));
      return;
    }

    await invoke('start_thumbnails', {
      scanId: result.scan_id,
      entries: flatEntries,
      highRes: highResThumbs,
      force: forceThumbnails,
    });
    if (request !== folderRequest || !isEditDatasetActive()) return;

    updateProgress();
    await loadSidecarCaptionsForCurrentFolder();
    if (request !== folderRequest || !isEditDatasetActive()) return;

    fullReset();
    if (forceThumbnails) gridContainer.scrollTop = savedScroll;
    window.dispatchEvent(new CustomEvent('edit-dataset-loaded', { detail: { stats, error: null } }));
  } catch (err) {
    if (request !== folderRequest) return;
    finishRebuild();
    console.error('scan_edit_dataset_folders error:', err);
    imageCountEl.textContent = 'Error';
    emptyState.classList.remove('hidden');
    emptyState.querySelector('.empty-state-text').textContent = String(err);
    hideProgress();
    window.dispatchEvent(new CustomEvent('edit-dataset-loaded', {
      detail: { stats: null, error: String(err) },
    }));
  }
}

export async function exitEditDatasetMode() {
  syncActiveGallerySettings();
  gridContainer.classList.remove('grid-container--edit-dataset');
  if (folderPathEl) {
    folderPathEl.setAttribute('contenteditable', 'plaintext-only');
    folderPathEl.title = 'Paste a folder path and press Enter to load it';
  }

  if (lastSingleFolder) {
    await loadFolder(lastSingleFolder);
    return;
  }

  const request = ++folderRequest;
  if (gridViewport.contains(document.activeElement)) document.activeElement.blur();
  setCurrentScanId(-1);
  await invoke('cancel_scan');
  if (request !== folderRequest) return;

  clearGridState();
  setCurrentFolder(null);
  finishRebuild();
  folderPathEl.textContent = '';
  imageCountEl.textContent = '';
  imageCountEl.classList.remove('visible');
  btnGroup.classList.remove('has-refresh');
  emptyState.classList.remove('hidden');
  emptyState.querySelector('.empty-state-text').textContent = 'Open a folder to load images';
  hideProgress();
}

export async function openFolder() {
  const selected = await open({ directory: true, multiple: false });
  if (!selected) return;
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
    if (isEditDatasetActive()) return;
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
    if (isEditDatasetActive()) return;
    el.textContent = currentFolder || '';
  });
}

export async function refreshFolder(options) {
  if (isEditDatasetActive()) {
    await loadEditDataset(options ?? {});
    return;
  }
  if (!currentFolder) return;
  await loadFolder(currentFolder, options ?? {});
}

export async function setupListeners() {
  await listen('thumbnail-ready', (event) => {
    const { thumb_path, width, height, source_path, scan_id } = event.payload;

    if (isEditDatasetActive()) {
      if (scan_id !== currentScanId || !source_path) return;
      const targets = tripletSlotIndexByPath.get(source_path);
      if (!targets || targets.length === 0) return;

      thumbPathsByPath.set(source_path, thumb_path);
      thumbDimsByPath.set(source_path, { width, height });
      editDatasetLoadedPaths.add(source_path);

      for (const { tripletIndex, slot } of targets) {
        const existing = visibleCells.get(tripletIndex);
        if (existing) {
          loadTripletSlotThumb(existing, source_path, thumb_path, slot, tripletIndex);
        }
      }

      updateProgress();
      return;
    }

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
    if (isEditDatasetActive()) {
      const failed = [...thumbPathsByPath.values()].filter((path) => !path).length;
      imageCountEl.textContent = formatEditDatasetCount(
        entries.length,
        editDatasetIncompleteCount,
        failed,
      );
      hideProgress();
      finishRebuild();
      return;
    }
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
  if (isEditDatasetActive()) {
    await loadEditDataset();
    return;
  }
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
