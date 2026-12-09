import { getCurrentWindow } from '@tauri-apps/api/window';
import './style.css';

import {
  fullThumbs, panelOpen, gridContainer, imageCountEl, btnMenu, btnRefresh, applyCaptionTextHeightToDom,
  applyCaptionFontSizeToDom, pinnedPreviewPalette,
} from './js/state.js';
import { calcColumns, resizeObserver, onScroll } from './js/grid.js';
import { refreshFolder, rebuildThumbnails, setupListeners, initFolderPathEdit } from './js/folder.js';
import { initMorseProgressBar } from './js/morseProgressBar.js';
import { setSidePanelOpen, toggleSidePanel, initPanelResize } from './js/panel.js';
import { initSidePanelContent } from './js/sidePanelContent.js';
import { initPopover } from './js/popover.js';
import { initCaptionToggle, buildStatsContent } from './js/header.js';
import { initSelectionInteraction } from './js/selection.js';
import { initImageViewer } from './js/imageViewer.js';
import { initCaptionPalette } from './js/captionPalette.js';
import { initAppTooltip } from './js/tooltip.js';
import { initDeleteConfirmModal } from './js/deleteConfirmModal.js';
import { initContextMenu } from './js/contextMenu.js';
import { initToolpanel } from './js/toolpanel.js';
// import { initCaptionReminder } from './js/captionReminder.js';
import { initToolbarFolderSlots } from './js/toolbarFolderSlots.js';
import { initCompareMode } from './js/compareMode.js';
import { initDatasetInspection } from './js/datasetInspection.js';

const appWindow = getCurrentWindow();

setTimeout(() => {
  appWindow.show();
  appWindow.setFocus();
  document.body.classList.add('ready');
}, 150);

async function init() {
  await setupListeners();
  initMorseProgressBar();
  initAppTooltip();
  initDeleteConfirmModal();
  initContextMenu();
  initToolpanel();
  if (fullThumbs) gridContainer.classList.add('full-thumbs');
  if (panelOpen) setSidePanelOpen(true);
  applyCaptionTextHeightToDom();
  applyCaptionFontSizeToDom();
  calcColumns();
  resizeObserver.observe(gridContainer);
  gridContainer.addEventListener('scroll', onScroll, { passive: true });
  btnMenu.addEventListener('click', toggleSidePanel);
  initToolbarFolderSlots();
  initFolderPathEdit();
  btnRefresh.addEventListener('click', () => refreshFolder());
  document.getElementById('btn-rebuild-thumbnails').addEventListener('click', rebuildThumbnails);
  initPanelResize();
  initSidePanelContent();
  initCaptionToggle();
  // initCaptionReminder();
  initSelectionInteraction();
  initImageViewer();
  initCaptionPalette(pinnedPreviewPalette);
  await initDatasetInspection();
  initCompareMode();
  initPopover(imageCountEl, document.getElementById('stats-popover'), {
    buildContent: buildStatsContent,
    delay: 300,
  });
}

document.addEventListener('DOMContentLoaded', init);
