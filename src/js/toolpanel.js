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
  themeLightness, themeHue, themeChroma, themeBackground,
  THEME_LIGHTNESS_DEFAULT, THEME_LIGHTNESS_MIN, THEME_LIGHTNESS_MAX,
  THEME_HUE_DEFAULT, THEME_HUE_MIN, THEME_HUE_MAX,
  THEME_CHROMA_DEFAULT, THEME_CHROMA_MIN, THEME_CHROMA_MAX,
  THEME_BACKGROUND_DEFAULT, THEME_BACKGROUND_OPTIONS,
  setThemeLightness, setThemeHue, setThemeChroma, setThemeBackground, resetTheme,
  pinnedPreviewPalette, setPinnedPreviewPalette,
  autocaptionAutoCollapse, setAutocaptionAutoCollapse,
  isEditDatasetActive,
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
  const inEditDataset = isEditDatasetActive();
  popoverEl.innerHTML = `
    <div class="popover-title-row">
      <div class="popover-title">Settings</div>
      ${inEditDataset ? '<span class="popover-mode-badge">Edit Dataset</span>' : ''}
    </div>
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
    <label class="popover-toggle-row" id="toggle-autocaption-autoclose">
      <span class="popover-toggle-label">Auto-collapse Autocaption</span>
      <div class="popover-toggle ${autocaptionAutoCollapse ? 'on' : ''}">
        <div class="popover-toggle-knob"></div>
      </div>
    </label>
    <div class="popover-divider"></div>
    <div class="popover-title-row">
      <div class="popover-title">Theme</div>
      <button type="button" class="popover-reset-btn" id="btn-reset-theme" title="Reset theme to defaults">Reset</button>
    </div>
    <div class="popover-select-row">
      <span class="popover-slider-label">Background</span>
      <div class="popover-select-wrap" id="theme-bg-select">
        <button type="button" class="popover-select-trigger" id="theme-bg-trigger" aria-haspopup="listbox" aria-expanded="false">
          <span class="popover-select-value" id="theme-bg-value">${(THEME_BACKGROUND_OPTIONS.find((o) => o.id === themeBackground) || THEME_BACKGROUND_OPTIONS[0]).label}</span>
        </button>
        <div class="popover-select-menu" id="theme-bg-menu" role="listbox" hidden>
          ${THEME_BACKGROUND_OPTIONS.map((o) => `
            <button type="button" class="popover-select-option" role="option" data-bg-id="${o.id}" aria-selected="${o.id === themeBackground ? 'true' : 'false'}">${o.label}</button>
          `).join('')}
        </div>
      </div>
    </div>
    <div class="popover-slider-row">
      <span class="popover-slider-label">Brightness</span>
      <input type="range" class="popover-slider" id="slider-theme-lightness"
        min="${THEME_LIGHTNESS_MIN}" max="${THEME_LIGHTNESS_MAX}" value="${themeLightness}" step="0.1" autocomplete="off">
      <span class="popover-slider-value" id="slider-theme-lightness-value">${themeLightness.toFixed(1)}%</span>
    </div>
    <div class="popover-slider-row">
      <span class="popover-slider-label">Hue</span>
      <input type="range" class="popover-slider popover-slider--hue" id="slider-theme-hue"
        min="${THEME_HUE_MIN}" max="${THEME_HUE_MAX}" value="${themeHue}" step="1" autocomplete="off">
      <span class="popover-slider-value" id="slider-theme-hue-value">${themeHue}°</span>
    </div>
    <div class="popover-slider-row">
      <span class="popover-slider-label">Chroma</span>
      <input type="range" class="popover-slider" id="slider-theme-chroma"
        min="${THEME_CHROMA_MIN}" max="${THEME_CHROMA_MAX}" value="${themeChroma}" step="0.001" autocomplete="off">
      <span class="popover-slider-value" id="slider-theme-chroma-value">${themeChroma.toFixed(3)}</span>
    </div>
    <div class="popover-divider"></div>
    <div class="popover-title">Move to folders</div>
    <div class="popover-folder-row">
      <button type="button" class="popover-folder-button" id="btn-move-root">Choose folder…</button>
      <button type="button" class="popover-folder-clear" id="btn-clear-move-root" aria-label="Clear move folder" title="Clear move folder">×</button>
    </div>
  `;

  const moveRootBtn = popoverEl.querySelector('#btn-move-root');
  const clearMoveRootBtn = popoverEl.querySelector('#btn-clear-move-root');
  const updateMoveRoot = () => {
    const hasRoot = Boolean(moveToRoot);
    moveRootBtn.textContent = hasRoot ? moveToRoot : 'Choose folder…';
    moveRootBtn.classList.toggle('is-empty', !hasRoot);
    if (hasRoot) {
      moveRootBtn.setAttribute('data-tooltip', moveToRoot);
    } else {
      moveRootBtn.removeAttribute('data-tooltip');
    }
    clearMoveRootBtn.disabled = !hasRoot;
  };
  updateMoveRoot();
  moveRootBtn.addEventListener('click', async () => {
    const selected = await open({ directory: true, multiple: false, defaultPath: moveToRoot || undefined });
    if (selected) {
      setMoveToRoot(selected);
      updateMoveRoot();
    }
  });
  clearMoveRootBtn.addEventListener('click', () => {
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

  const toggleAcAutoCloseRow = popoverEl.querySelector('#toggle-autocaption-autoclose');
  const toggleAcAutoCloseEl = toggleAcAutoCloseRow?.querySelector('.popover-toggle');
  if (toggleAcAutoCloseRow && toggleAcAutoCloseEl) {
    toggleAcAutoCloseRow.addEventListener('click', (e) => {
      e.stopPropagation();
      setAutocaptionAutoCollapse(!autocaptionAutoCollapse);
      toggleAcAutoCloseEl.classList.toggle('on', autocaptionAutoCollapse);
    });
  }

  const lightSlider = popoverEl.querySelector('#slider-theme-lightness');
  const lightValueEl = popoverEl.querySelector('#slider-theme-lightness-value');
  const hueSlider = popoverEl.querySelector('#slider-theme-hue');
  const hueValueEl = popoverEl.querySelector('#slider-theme-hue-value');
  const chromaSlider = popoverEl.querySelector('#slider-theme-chroma');
  const chromaValueEl = popoverEl.querySelector('#slider-theme-chroma-value');
  const resetThemeBtn = popoverEl.querySelector('#btn-reset-theme');
  const bgSelectWrap = popoverEl.querySelector('#theme-bg-select');
  const bgTrigger = popoverEl.querySelector('#theme-bg-trigger');
  const bgValueEl = popoverEl.querySelector('#theme-bg-value');
  const bgMenu = popoverEl.querySelector('#theme-bg-menu');

  const closeBgMenu = () => {
    if (!bgSelectWrap || !bgMenu || !bgTrigger) return;
    bgSelectWrap.classList.remove('is-open');
    bgMenu.hidden = true;
    bgTrigger.setAttribute('aria-expanded', 'false');
  };

  const syncThemeControls = () => {
    if (lightSlider && lightValueEl) {
      lightSlider.value = String(themeLightness);
      lightValueEl.textContent = `${themeLightness.toFixed(1)}%`;
    }
    if (hueSlider && hueValueEl) {
      hueSlider.value = String(themeHue);
      hueValueEl.textContent = `${themeHue}°`;
    }
    if (chromaSlider && chromaValueEl) {
      chromaSlider.value = String(themeChroma);
      chromaValueEl.textContent = themeChroma.toFixed(3);
    }
    if (bgValueEl && bgMenu) {
      const opt = THEME_BACKGROUND_OPTIONS.find((o) => o.id === themeBackground) || THEME_BACKGROUND_OPTIONS[0];
      bgValueEl.textContent = opt.label;
      bgMenu.querySelectorAll('.popover-select-option').forEach((btn) => {
        btn.setAttribute('aria-selected', btn.dataset.bgId === themeBackground ? 'true' : 'false');
      });
    }
    if (resetThemeBtn) {
      const isDefault =
        Math.abs(themeLightness - THEME_LIGHTNESS_DEFAULT) < 0.05 &&
        themeHue === THEME_HUE_DEFAULT &&
        Math.abs(themeChroma - THEME_CHROMA_DEFAULT) < 0.0005 &&
        themeBackground === THEME_BACKGROUND_DEFAULT;
      resetThemeBtn.disabled = isDefault;
    }
  };
  syncThemeControls();

  if (bgTrigger && bgMenu && bgSelectWrap) {
    bgTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = bgMenu.hidden;
      bgSelectWrap.classList.toggle('is-open', willOpen);
      bgMenu.hidden = !willOpen;
      bgTrigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });

    bgMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.target.closest('.popover-select-option');
      if (!btn) return;
      setThemeBackground(btn.dataset.bgId);
      syncThemeControls();
      closeBgMenu();
    });

    popoverEl.addEventListener('click', (e) => {
      if (!bgSelectWrap.contains(e.target)) closeBgMenu();
    });
  }

  const startThemeDrag = () => document.documentElement.classList.add('is-theme-dragging');
  const endThemeDrag = () => {
    document.documentElement.classList.remove('is-theme-dragging');
    saveSettings();
  };

  if (lightSlider) {
    lightSlider.addEventListener('pointerdown', startThemeDrag);
    lightSlider.addEventListener('input', () => {
      startThemeDrag();
      setThemeLightness(parseFloat(lightSlider.value));
      syncThemeControls();
    });
    lightSlider.addEventListener('change', endThemeDrag);
    lightSlider.addEventListener('pointerup', endThemeDrag);
  }

  if (hueSlider) {
    hueSlider.addEventListener('pointerdown', startThemeDrag);
    hueSlider.addEventListener('input', () => {
      startThemeDrag();
      setThemeHue(parseInt(hueSlider.value, 10));
      syncThemeControls();
    });
    hueSlider.addEventListener('change', endThemeDrag);
    hueSlider.addEventListener('pointerup', endThemeDrag);
  }

  if (chromaSlider) {
    chromaSlider.addEventListener('pointerdown', startThemeDrag);
    chromaSlider.addEventListener('input', () => {
      startThemeDrag();
      setThemeChroma(parseFloat(chromaSlider.value));
      syncThemeControls();
    });
    chromaSlider.addEventListener('change', endThemeDrag);
    chromaSlider.addEventListener('pointerup', endThemeDrag);
  }

  if (resetThemeBtn) {
    resetThemeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      resetTheme();
      syncThemeControls();
    });
  }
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

export function selectGridIndices(indices) {
  selectedIndices.clear();
  for (const idx of indices) {
    if (Number.isInteger(idx) && idx >= 0 && idx < entries.length) {
      selectedIndices.add(idx);
    }
  }
  if (selectedIndices.size > 0 && interactionMode !== 'select') {
    setInteractionMode('select');
  }
  syncSelectModeUI(interactionMode === 'select');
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

  if (e.shiftKey && e.code === 'Space') {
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
  const removeAllBtn = document.getElementById('btn-remove-all-captions');
  if (removeAllBtn) removeAllBtn.disabled = !captionMode;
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
      placement: 'bottom',
      delay: 0,
      group: 'header-right-tools',
    });
  }

  const shortcutsBtn = document.getElementById('btn-shortcuts');
  const shortcutsPopover = document.getElementById('shortcuts-popover');
  if (shortcutsBtn && shortcutsPopover) {
    initPopover(shortcutsBtn, shortcutsPopover, {
      placement: 'bottom',
      delay: 0,
      group: 'header-right-tools',
    });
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
