import { toolbarOpenSlotsEl, btnGroup } from './state.js';
import { openFolderForSlot } from './folder.js';

const OPEN_BTN_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 19a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v1"/><path d="M20.5 16.5a2.5 2.5 0 0 0-2.5-2.5H6l-2 5h14.5a2.5 2.5 0 0 0 2-1"/></svg>`;

/**
 * Rebuild toolbar open-folder control(s): one "Open Folder" or N × "Load Folder K".
 * @param {number} slotCount — 1, 2, or 3
 */
export function renderToolbarFolderOpenButtons(slotCount) {
  const wrap = toolbarOpenSlotsEl;
  const group = btnGroup;
  if (!wrap || !group) return;

  const n = slotCount >= 2 && slotCount <= 3 ? slotCount : 1;
  group.classList.toggle('multi-open-slots', n > 1);
  wrap.replaceChildren();

  for (let i = 0; i < n; i++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.autocomplete = 'off';
    btn.dataset.openSlot = String(i);

    btn.classList.add('toolbar-btn', 'toolbar-slot-open-btn');
    if (n === 1) {
      btn.id = 'btn-open';
      btn.classList.add('btn-group-main');
      btn.innerHTML = `${OPEN_BTN_ICON}<span class="toolbar-slot-open-label">Open Folder</span>`;
    } else {
      btn.classList.add('toolbar-slot-open-btn--segment');
      if (i === 0) btn.classList.add('toolbar-slot-open-btn--first');
      else if (i === n - 1) btn.classList.add('toolbar-slot-open-btn--last');
      else btn.classList.add('toolbar-slot-open-btn--mid');

      btn.innerHTML = `${OPEN_BTN_ICON}<span class="toolbar-slot-open-label">Load Folder ${i + 1}</span>`;
      if (i === 0) btn.id = 'btn-open';
      else btn.removeAttribute('id');
    }

    wrap.appendChild(btn);
  }
}

export function initToolbarFolderSlots() {
  const wrap = toolbarOpenSlotsEl;
  if (!wrap) return;

  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-open-slot]');
    if (!btn || !wrap.contains(btn)) return;
    const slot = parseInt(btn.dataset.openSlot, 10);
    if (Number.isFinite(slot)) openFolderForSlot(slot);
  });
}
