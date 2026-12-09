import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import {
  entries, interactionMode, selectedIndices, setInteractionMode,
  gridContainer,
  CELL_SIZE, CELL_SIZE_MIN, CELL_SIZE_MAX,
  highResThumbs, fullThumbs, currentFolder,
  setCellSize, setHighResThumbs, setFullThumbs, saveSettings,
  captionMode, setCaptionTextHeight, captionTextHeight,
  CAPTION_TEXT_HEIGHT_MIN, CAPTION_TEXT_HEIGHT_MAX,
  setCaptionFontSize, captionFontSize,
  CAPTION_FONT_SIZE_MIN, CAPTION_FONT_SIZE_MAX,
  pinnedPreviewPalette, setPinnedPreviewPalette,
  removeCaptionsForPaths,
  moveToRoot, setMoveToRoot,
} from './state.js';
import { refreshVisibleSelectStyles, fullReset, relayoutAfterCaptionHeightChange, syncVisibleCaptionInputsFromState } from './grid.js';
import { refreshFolder } from './folder.js';
import { initPopover } from './popover.js';
import { syncAutocaptionDockWithCaptionMode, toggleAutocaptionDock, initAutocaption } from './autocaption.js';

const THUMBNAIL_SIZE = { min: CELL_SIZE_MIN, max: CELL_SIZE_MAX };
const CAPTION_SIZE = { min: CAPTION_TEXT_HEIGHT_MIN, max: CAPTION_TEXT_HEIGHT_MAX };
const CAPTION_FONT = { min: CAPTION_FONT_SIZE_MIN, max: CAPTION_FONT_SIZE_MAX };

export function buildSettingsContent(popoverEl) {
  popoverEl.innerHTML = `
    <div class="popover-title">Settings</div>
    <div class="popover-slider-row">
      <span class="popover-slider-label">Thumbnail Size</span>
      <input type="range" class="popover-slider" id="slider-thumb-size"
        min="${THUMBNAIL_SIZE.min}" max="${THUMBNAIL_SIZE.max}" value="${CELL_SIZE}" step="1" autocomplete="off">
      <span class="popover-slider-value" id="slider-thumb-value">${CELL_SIZE}px</span>
    </div>
    <div class="popover-slider-row">
      <span class="popover-slider-label">Caption Height</span>
      <input type="range" class="popover-slider" id="slider-caption-height"
        min="${CAPTION_SIZE.min}" max="${CAPTION_SIZE.max}" value="${captionTextHeight}" step="1" autocomplete="off">
      <span class="popover-slider-value" id="slider-caption-height-value">${captionTextHeight}px</span>
    </div>
    <div class="popover-slider-row">
      <span class="popover-slider-label">Caption Font Size</span>
      <input type="range" class="popover-slider" id="slider-caption-font"
        min="${CAPTION_FONT.min}" max="${CAPTION_FONT.max}" value="${captionFontSize}" step="1" autocomplete="off">
      <span class="popover-slider-value" id="slider-caption-font-value">${captionFontSize}px</span>
    </div>
    <div class="popover-divider"></div>
    <label class="popover-toggle-row" id="toggle-full">
      <span class="popover-toggle-label">Full Thumbnails</span>
      <div class="popover-toggle ${fullThumbs ? 'on' : ''}">
        <div class="popover-toggle-knob"></div>
      </div>
    </label>
    <label class="popover-toggle-row" id="toggle-hires">
      <span class="popover-toggle-label">High Res Thumbnails</span>
      <div class="popover-toggle ${highResThumbs ? 'on' : ''}">
        <div class="popover-toggle-knob"></div>
      </div>
    </label>
    <label class="popover-toggle-row" id="toggle-preview-palette">
      <span class="popover-toggle-label">Pinned Preview Palette</span>
      <div class="popover-toggle ${pinnedPreviewPalette ? 'on' : ''}">
        <div class="popover-toggle-knob"></div>
      </div>
    </label>
    <div class="popover-divider"></div>
    <div class="popover-title">Move to folders</div>
    <div class="popover-folder-row">
      <button type="button" class="popover-folder-button" id="btn-move-root">Choose folder…</button>
      <button type="button" class="popover-folder-clear" id="btn-clear-move-root" aria-label="Clear move folder" title="Clear move folder">×</button>
    </div>
    <div class="popover-folder-path" id="move-root-path"></div>
  `;

  const moveRootPath = popoverEl.querySelector('#move-root-path');
  const updateMoveRoot = () => {
    moveRootPath.textContent = moveToRoot || 'No folder selected';
    moveRootPath.title = moveToRoot;
    popoverEl.querySelector('#btn-clear-move-root').disabled = !moveToRoot;
  };
  updateMoveRoot();
  popoverEl.querySelector('#btn-move-root').addEventListener('click', async () => {
    const selected = await open({ directory: true, multiple: false, defaultPath: moveToRoot || undefined });
    if (selected) {
      setMoveToRoot(selected);
      updateMoveRoot();
    }
  });
  popoverEl.querySelector('#btn-clear-move-root').addEventListener('click', () => {
    setMoveToRoot('');
    updateMoveRoot();
  });

  const slider = popoverEl.querySelector('#slider-thumb-size');
  const valueEl = popoverEl.querySelector('#slider-thumb-value');
  const capSlider = popoverEl.querySelector('#slider-caption-height');
  const capValueEl = popoverEl.querySelector('#slider-caption-height-value');

  slider.addEventListener('input', () => {
    const val = parseInt(slider.value, 10);
    setCellSize(val);
    valueEl.textContent = val + 'px';
    gridContainer.classList.add('resizing');
    fullReset();
  });

  slider.addEventListener('change', () => {
    gridContainer.classList.remove('resizing');
    fullReset();
    saveSettings();
  });

  if (capSlider && capValueEl) {
    const applyCaptionFromSlider = () => {
      const val = parseInt(capSlider.value, 10);
      if (!Number.isFinite(val)) return;
      setCaptionTextHeight(val);
      capValueEl.textContent = `${captionTextHeight}px`;
      if (captionMode) {
        relayoutAfterCaptionHeightChange();
      }
    };
    capSlider.addEventListener('input', applyCaptionFromSlider);
    capSlider.addEventListener('change', () => {
      applyCaptionFromSlider();
      saveSettings();
    });
  }

  const fontSlider = popoverEl.querySelector('#slider-caption-font');
  const fontValueEl = popoverEl.querySelector('#slider-caption-font-value');
  if (fontSlider && fontValueEl) {
    const applyFontFromSlider = () => {
      const val = parseInt(fontSlider.value, 10);
      if (!Number.isFinite(val)) return;
      setCaptionFontSize(val);
      fontValueEl.textContent = `${captionFontSize}px`;
    };
    fontSlider.addEventListener('input', applyFontFromSlider);
    fontSlider.addEventListener('change', () => {
      applyFontFromSlider();
      saveSettings();
    });
  }

  const toggleFullRow = popoverEl.querySelector('#toggle-full');
  const toggleFullEl = toggleFullRow.querySelector('.popover-toggle');
  toggleFullRow.addEventListener('click', (e) => {
    e.stopPropagation();
    setFullThumbs(!fullThumbs);
    toggleFullEl.classList.toggle('on', fullThumbs);
    gridContainer.classList.toggle('full-thumbs', fullThumbs);
    saveSettings();
  });

  const toggleHiresRow = popoverEl.querySelector('#toggle-hires');
  const toggleHiresEl = toggleHiresRow.querySelector('.popover-toggle');
  toggleHiresRow.addEventListener('click', (e) => {
    e.stopPropagation();
    setHighResThumbs(!highResThumbs);
    toggleHiresEl.classList.toggle('on', highResThumbs);
    saveSettings();
    if (currentFolder) refreshFolder();
  });

  const togglePaletteRow = popoverEl.querySelector('#toggle-preview-palette');
  const togglePaletteEl = togglePaletteRow.querySelector('.popover-toggle');
  togglePaletteRow.addEventListener('click', (e) => {
    e.stopPropagation();
    setPinnedPreviewPalette(!pinnedPreviewPalette);
    togglePaletteEl.classList.toggle('on', pinnedPreviewPalette);
  });
}

let selectModeToastShowTimer = null;
let selectModeToastHideTimer = null;

function showSelectModeToast() {
  const el = document.getElementById('select-mode-toast');
  if (!el) return;
  clearTimeout(selectModeToastShowTimer);
  clearTimeout(selectModeToastHideTimer);
  el.setAttribute('aria-hidden', 'false');
  el.classList.add('toast--visible');
  selectModeToastShowTimer = setTimeout(() => {
    el.classList.remove('toast--visible');
    selectModeToastHideTimer = setTimeout(() => {
      el.setAttribute('aria-hidden', 'true');
    }, 450);
  }, 4000);
}

function syncSelectModeUI(on) {
  const btn = document.getElementById('btn-mode-select');
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.setAttribute('aria-label', on ? 'Select mode: on' : 'Select mode: off');
  document.getElementById('btn-clear-selection').disabled = !on;
  document.getElementById('btn-select-all').disabled = !on;
  gridContainer.classList.toggle('select-mode', on);
  refreshVisibleSelectStyles();
}


function toggleSelectMode() {
  const next = interactionMode === 'select' ? 'pointer' : 'select';
  setInteractionMode(next);
  syncSelectModeUI(next === 'select');
}

/** True when focus is in a field where letter keys should type, not trigger shortcuts. */
function isEditableTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/** 'A' in select mode: select all, or deselect all if everything is already selected. */
function toggleSelectAll() {
  const allSelected = entries.length > 0 && selectedIndices.size >= entries.length;
  selectedIndices.clear();
  if (!allSelected) {
    for (let i = 0; i < entries.length; i += 1) selectedIndices.add(i);
  }
  refreshVisibleSelectStyles();
}

function clearSelection() {
  selectedIndices.clear();
  refreshVisibleSelectStyles();
}

function onGlobalShortcutKey(e) {
  if (e.ctrlKey || e.metaKey || e.repeat) return;
  if (isEditableTarget(e.target)) return;
  // The image viewer owns its own keys while open.
  const viewer = document.getElementById('image-viewer');
  if (viewer && !viewer.hasAttribute('hidden')) return;

  if (e.altKey) {
    if (!e.shiftKey && e.code === 'KeyA' && selectedIndices.size > 0) {
      e.preventDefault();
      clearSelection();
    }
    return;
  }

  if (e.shiftKey && e.code === 'Space' && captionMode) {
    e.preventDefault();
    toggleAutocaptionDock();
    return;
  }

  const key = e.key.toLowerCase();
  if (key === 's') {
    e.preventDefault();
    toggleSelectMode();
  } else if (key === 'a' && interactionMode === 'select') {
    e.preventDefault();
    toggleSelectAll();
  }
}

export function syncCaptionToolpanel() {
  const autocaptionBtn = document.getElementById('btn-autocaption');
  if (!autocaptionBtn) return;
  autocaptionBtn.disabled = !captionMode;
  document.getElementById('btn-remove-all-captions').disabled = !captionMode;
  syncAutocaptionDockWithCaptionMode(!!captionMode);
}

export function initToolpanel() {
  if (!document.getElementById('toolpanel')) return;

  syncSelectModeUI(interactionMode === 'select');
  syncCaptionToolpanel();

  const btnSettings = document.getElementById('btn-settings');
  const settingsPopover = document.getElementById('settings-popover');
  if (btnSettings && settingsPopover) {
    initPopover(btnSettings, settingsPopover, {
      buildContent: buildSettingsContent,
      placement: 'left',
      delay: 0,
    });
  }

  const shortcutsBtn = document.getElementById('btn-shortcuts');
  const shortcutsPopover = document.getElementById('shortcuts-popover');
  if (shortcutsBtn && shortcutsPopover) {
    initPopover(shortcutsBtn, shortcutsPopover, { placement: 'left', delay: 0 });
  }

  document.getElementById('btn-mode-select')?.addEventListener('click', toggleSelectMode);

  document.getElementById('btn-clear-selection')?.addEventListener('click', clearSelection);

  document.getElementById('btn-select-all')?.addEventListener('click', () => {
    for (let i = 0; i < entries.length; i += 1) selectedIndices.add(i);
    refreshVisibleSelectStyles();
  });

  document.addEventListener('keydown', onGlobalShortcutKey);

  initAutocaption();

  document.getElementById('btn-remove-all-captions')?.addEventListener('click', async () => {
    if (!currentFolder || entries.length === 0) return;
    const captions = {};
    for (const e of entries) captions[e.path] = '';
    try {
      await invoke('save_caption_sidecars', { captions });
    } catch (e) {
      console.error('save_caption_sidecars', e);
    }
    removeCaptionsForPaths(entries.map((e) => e.path));
    syncVisibleCaptionInputsFromState();
  });

}
