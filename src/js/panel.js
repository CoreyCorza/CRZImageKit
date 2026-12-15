import {
  panelOpen, panelWidth, setPanelOpen, setPanelWidth, saveSettings,
  sidePanel, sidePanelHandle, btnMenu, appContent,
} from './state.js';
import { calcColumns, fullReset, relayoutGridViewport } from './grid.js';

const PANEL_MIN = 260;
const PANEL_MAX = 500;

export function setSidePanelOpen(open) {
  setPanelOpen(open);
  if (!sidePanel) return;
  sidePanel.classList.toggle('open', open);
  btnMenu?.classList.toggle('active', open);

  if (open) {
    appContent?.classList.add('panel-open');
    sidePanel.style.width = panelWidth + 'px';
  } else {
    sidePanel.style.width = '';
    appContent?.classList.remove('panel-open');
  }

  calcColumns();
  fullReset();
  saveSettings();
}

export function toggleSidePanel() {
  setSidePanelOpen(!panelOpen);
}

export function initPanelResize() {
  if (!sidePanel || !sidePanelHandle) return;
  let startX, startW;

  function onMouseDown(e) {
    if (!sidePanel.classList.contains('open')) return;
    e.preventDefault();
    startX = e.clientX;
    startW = sidePanel.offsetWidth;
    sidePanelHandle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }

  function onMouseMove(e) {
    const dx = e.clientX - startX;
    const newW = Math.min(PANEL_MAX, Math.max(PANEL_MIN, startW + dx));
    setPanelWidth(newW);
    sidePanel.style.width = newW + 'px';

    calcColumns();
    relayoutGridViewport();
  }

  function onMouseUp() {
    sidePanelHandle.classList.remove('dragging');
    document.body.style.cursor = '';
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
    saveSettings();
  }

  sidePanelHandle.addEventListener('mousedown', onMouseDown);
}
