import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  currentFolder,
  editDatasetEnabled,
  editDatasetSyncCaptions,
  editDatasetFolders,
  editDatasetSuffixes,
  areEditDatasetFoldersReady,
  isEditDatasetActive,
  setEditDatasetEnabled,
  setEditDatasetSyncCaptions,
  setEditDatasetFolder,
  setEditDatasetSuffix,
  clearEditDatasetFolders,
} from './state.js';
import { EDIT_DATASET_SLOTS } from './editDatasetMatching.js';
import { loadFolder, loadEditDataset, exitEditDatasetMode } from './folder.js';
import { closeViewerIfOpen } from './imageViewer.js';

function parentDir(path) {
  if (!path) return undefined;
  const trimmed = path.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  return idx > 0 ? trimmed.slice(0, idx) : undefined;
}

function cleanPastedPath(raw) {
  return String(raw || '')
    .replace(/[\r\n]+/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
}

export function initEditDataset() {
  const group = document.getElementById('edit-dataset-group');
  const toggleBtn = document.getElementById('btn-edit-dataset-toggle');
  const menuBtn = document.getElementById('btn-edit-dataset-menu');
  const panel = document.getElementById('edit-dataset-panel');
  const statusEl = document.getElementById('edit-dataset-panel-status');
  const hintEl = document.getElementById('edit-dataset-panel-hint');
  const summaryEl = document.getElementById('edit-dataset-panel-summary');
  const clearAllBtn = document.getElementById('btn-edit-dataset-clear-all');
  const syncCaptionsRow = document.getElementById('edit-dataset-sync-captions-row');
  const syncCaptionsToggle = document.getElementById('edit-dataset-sync-captions-toggle');
  const gridArea = document.getElementById('grid-area');
  const mainDropOverlay = document.getElementById('main-drop-overlay');
  const mainDropTitle = document.getElementById('main-drop-title');
  const mainDropSub = document.getElementById('main-drop-sub');

  if (!group || !toggleBtn || !menuBtn || !panel) return;

  let wasActive = false;
  let pickingFolder = false;
  let lastError = null;
  let lastStats = null;
  let draggedPathCount = 0;
  let dragCheckSeq = 0;

  function positionPanel() {
    if (panel.hidden) return;
    const rect = group.getBoundingClientRect();
    const gap = 6;
    const edge = 8;
    const width = panel.offsetWidth || 410;
    const left = Math.max(edge, Math.min(rect.left, window.innerWidth - width - edge));
    const top = Math.min(rect.bottom + gap, Math.max(edge, window.innerHeight - panel.offsetHeight - edge));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  }

  function openPanel() {
    if (!panel.hidden) return;
    panel.hidden = false;
    menuBtn.setAttribute('aria-expanded', 'true');
    syncUI();
    positionPanel();
  }

  function closePanel({ restoreFocus = false } = {}) {
    if (panel.hidden) return;
    panel.hidden = true;
    menuBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) menuBtn.focus();
  }

  function filledCount() {
    let count = 0;
    for (const slot of EDIT_DATASET_SLOTS) {
      if (editDatasetFolders[slot]?.trim()) count += 1;
    }
    return count;
  }

  function syncUI() {
    const count = filledCount();
    const ready = areEditDatasetFoldersReady();
    const active = isEditDatasetActive();
    const pending = editDatasetEnabled && !ready;

    toggleBtn.classList.toggle('active', active);
    toggleBtn.classList.toggle('pending', pending);
    toggleBtn.setAttribute('aria-pressed', editDatasetEnabled ? 'true' : 'false');

    if (statusEl) {
      statusEl.textContent = ready ? '3 / 3 ready' : `${count} / 3`;
      statusEl.classList.toggle('ready', ready);
    }

    if (hintEl) {
      if (lastError) {
        hintEl.hidden = false;
        hintEl.classList.add('error');
        hintEl.textContent = lastError;
      } else if (pending) {
        hintEl.hidden = false;
        hintEl.classList.remove('error');
        hintEl.textContent = 'Select all 3 folders (Control 1, Control 2, Target) to switch the gallery to 3-image triplets.';
      } else {
        hintEl.hidden = true;
        hintEl.classList.remove('error');
        hintEl.textContent = '';
      }
    }

    for (const slot of EDIT_DATASET_SLOTS) {
      const pathVal = editDatasetFolders[slot] || '';
      const suffixVal = editDatasetSuffixes[slot] || '';
      const row = panel.querySelector(`.edit-dataset-slot-row[data-slot="${slot}"]`);
      const pathInput = panel.querySelector(`.edit-dataset-path-input[data-slot="${slot}"]`);
      const suffixInput = panel.querySelector(`.edit-dataset-suffix-input[data-slot="${slot}"]`);
      const clearBtn = panel.querySelector(`.edit-dataset-clear-btn[data-slot="${slot}"]`);

      if (row) row.classList.toggle('missing-highlight', pending && !pathVal);
      if (pathInput && document.activeElement !== pathInput) {
        pathInput.value = pathVal;
        pathInput.title = pathVal;
      }
      if (suffixInput && document.activeElement !== suffixInput) {
        suffixInput.value = suffixVal;
      }
      if (clearBtn) clearBtn.disabled = !pathVal;
    }

    if (clearAllBtn) {
      clearAllBtn.disabled = count === 0;
    }

    if (syncCaptionsRow) {
      syncCaptionsRow.setAttribute('aria-checked', editDatasetSyncCaptions ? 'true' : 'false');
    }
    if (syncCaptionsToggle) {
      syncCaptionsToggle.classList.toggle('on', editDatasetSyncCaptions);
    }

    if (summaryEl) {
      if (active && lastStats) {
        const { total, incomplete } = lastStats;
        const base = `${total} ${total === 1 ? 'triplet' : 'triplets'}`;
        summaryEl.textContent = incomplete > 0
          ? `${base} \u00b7 ${incomplete} with missing image`
          : `${base} \u00b7 all complete`;
        summaryEl.classList.toggle('has-warning', incomplete > 0);
      } else if (ready && !editDatasetEnabled) {
        summaryEl.textContent = 'Ready \u2014 click Edit Dataset to view triplets';
        summaryEl.classList.remove('has-warning');
      } else {
        summaryEl.textContent = 'Matches by filename stem (e.g. 001)';
        summaryEl.classList.remove('has-warning');
      }
    }

    if (!panel.hidden) positionPanel();
  }

  async function applyModeChange({ forceReload = false } = {}) {
    const active = isEditDatasetActive();
    syncUI();

    if (active) {
      if (!wasActive || forceReload) {
        const transitioned = !wasActive;
        wasActive = true;
        lastError = null;
        lastStats = null;
        if (transitioned) {
          window.dispatchEvent(new CustomEvent('edit-dataset-state-changed'));
        }
        await loadEditDataset();
      }
    } else if (wasActive) {
      wasActive = false;
      lastError = null;
      lastStats = null;
      window.dispatchEvent(new CustomEvent('edit-dataset-state-changed'));
      await exitEditDatasetMode();
      syncUI();
    }
  }

  function defaultBrowsePath(slot) {
    if (editDatasetFolders[slot]) return editDatasetFolders[slot];
    for (const other of EDIT_DATASET_SLOTS) {
      if (editDatasetFolders[other]) {
        return parentDir(editDatasetFolders[other]) || editDatasetFolders[other];
      }
    }
    return parentDir(currentFolder) || currentFolder || undefined;
  }

  toggleBtn.addEventListener('click', async () => {
    lastError = null;
    const next = !editDatasetEnabled;
    setEditDatasetEnabled(next);

    if (next && !areEditDatasetFoldersReady()) {
      syncUI();
      openPanel();
      return;
    }

    if (next && areEditDatasetFoldersReady()) {
      closePanel();
    }

    await applyModeChange();
  });

  menuBtn.addEventListener('click', () => {
    if (panel.hidden) openPanel();
    else closePanel();
  });

  for (const browseBtn of panel.querySelectorAll('.edit-dataset-browse-btn')) {
    browseBtn.addEventListener('click', async () => {
      const slot = browseBtn.dataset.slot;
      if (!slot || pickingFolder) return;
      pickingFolder = true;
      try {
        const selected = await open({
          directory: true,
          multiple: false,
          defaultPath: defaultBrowsePath(slot),
        });
        if (selected && typeof selected === 'string') {
          lastError = null;
          setEditDatasetFolder(slot, selected);
          await applyModeChange({ forceReload: true });
        }
      } finally {
        pickingFolder = false;
      }
    });
  }

  for (const clearBtn of panel.querySelectorAll('.edit-dataset-clear-btn')) {
    clearBtn.addEventListener('click', async () => {
      const slot = clearBtn.dataset.slot;
      if (!slot) return;
      lastError = null;
      setEditDatasetFolder(slot, '');
      await applyModeChange();
    });
  }

  for (const pathInput of panel.querySelectorAll('.edit-dataset-path-input')) {
    const slot = pathInput.dataset.slot;
    const commit = async () => {
      const cleaned = cleanPastedPath(pathInput.value);
      if (cleaned === editDatasetFolders[slot]) {
        pathInput.value = cleaned;
        return;
      }
      lastError = null;
      setEditDatasetFolder(slot, cleaned);
      await applyModeChange({ forceReload: true });
    };
    pathInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        pathInput.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        pathInput.value = editDatasetFolders[slot] || '';
        pathInput.blur();
      }
    });
    pathInput.addEventListener('blur', () => {
      commit().catch((err) => console.error('editDataset commit path', err));
    });
  }

  for (const suffixInput of panel.querySelectorAll('.edit-dataset-suffix-input')) {
    const slot = suffixInput.dataset.slot;
    const commit = async () => {
      const cleaned = suffixInput.value.trim();
      if (cleaned === editDatasetSuffixes[slot]) return;
      setEditDatasetSuffix(slot, cleaned);
      if (isEditDatasetActive()) {
        await applyModeChange({ forceReload: true });
      } else {
        syncUI();
      }
    };
    suffixInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        suffixInput.blur();
      }
    });
    suffixInput.addEventListener('blur', () => {
      commit().catch((err) => console.error('editDataset commit suffix', err));
    });
  }

  clearAllBtn?.addEventListener('click', async () => {
    lastError = null;
    clearEditDatasetFolders();
    await applyModeChange();
  });

  if (syncCaptionsRow) {
    const toggleSync = () => {
      setEditDatasetSyncCaptions(!editDatasetSyncCaptions);
      syncUI();
    };
    syncCaptionsRow.addEventListener('click', toggleSync);
    syncCaptionsRow.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        toggleSync();
      }
    });
  }

  function setDragHighlight(slotName, { highlightPanel = false, highlightAllSlots = false } = {}) {
    panel.classList.toggle('drag-over-panel', highlightPanel || highlightAllSlots);
    for (const row of panel.querySelectorAll('.edit-dataset-slot-row')) {
      row.classList.toggle(
        'drag-over',
        highlightAllSlots || Boolean(slotName && row.dataset.slot === slotName),
      );
    }
  }

  function hitTestPanelPosition(physicalPos) {
    if (!physicalPos || panel.hidden) return { slot: null, inPanel: false };
    const dpr = window.devicePixelRatio || 1;
    const x = physicalPos.x / dpr;
    const y = physicalPos.y / dpr;

    for (const row of panel.querySelectorAll('.edit-dataset-slot-row')) {
      const r = row.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return { slot: row.dataset.slot || null, inPanel: true };
      }
    }

    const pr = panel.getBoundingClientRect();
    const inPanel = x >= pr.left && x <= pr.right && y >= pr.top && y <= pr.bottom;
    return { slot: null, inPanel };
  }

  function setMainDropHighlight(active, folderCount = 0) {
    if (!mainDropOverlay) return;
    const show = Boolean(active && folderCount > 0);
    mainDropOverlay.classList.toggle('is-visible', show);
    mainDropOverlay.setAttribute('aria-hidden', show ? 'false' : 'true');
    if (!show) return;
    if (folderCount === 1) {
      if (mainDropTitle) mainDropTitle.textContent = 'Open Folder';
      if (mainDropSub) mainDropSub.textContent = 'Drop to load in Normal mode';
    } else if (folderCount === 2) {
      if (mainDropTitle) mainDropTitle.textContent = 'Set Up Edit Dataset';
      if (mainDropSub) mainDropSub.textContent = 'Drop 2 folders and pick the 3rd slot';
    } else {
      if (mainDropTitle) mainDropTitle.textContent = 'Open Edit Dataset';
      if (mainDropSub) mainDropSub.textContent = 'Drop 3 folders to load triplets';
    }
  }

  function hitTestMainArea(physicalPos) {
    if (!physicalPos || !gridArea) return false;
    const dpr = window.devicePixelRatio || 1;
    const x = physicalPos.x / dpr;
    const y = physicalPos.y / dpr;
    const r = gridArea.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  const folderSortCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  function folderNameOf(p) {
    return String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  }

  function assignMultipleDroppedFolders(paths, { clearUnassigned = false } = {}) {
    // Sort naturally so Windows Explorer's "grabbed item first" HDROP order
    // never scrambles sequential folders like 01 / 02 / 03.
    const remaining = [...paths].sort((a, b) =>
      folderSortCollator.compare(folderNameOf(a), folderNameOf(b)),
    );
    const assigned = { control1: null, control2: null, target: null };
    const matchers = [
      ['control1', /(^|[\s_-])(control[\s_-]?1|ctrl[\s_-]?1|c1|source|input)([\s_-]|$)/i],
      ['control2', /(^|[\s_-])(control[\s_-]?2|ctrl[\s_-]?2|c2|ref|reference)([\s_-]|$)/i],
      ['target', /(^|[\s_-])(target|tgt|output|edited|result)([\s_-]|$)/i],
    ];
    for (const [slot, re] of matchers) {
      const idx = remaining.findIndex((p) => re.test(folderNameOf(p)));
      if (idx >= 0) {
        assigned[slot] = remaining.splice(idx, 1)[0];
      }
    }
    for (const slot of EDIT_DATASET_SLOTS) {
      if (!assigned[slot] && remaining.length > 0) {
        assigned[slot] = remaining.shift();
      }
      if (assigned[slot]) {
        setEditDatasetFolder(slot, cleanPastedPath(assigned[slot]));
      } else if (clearUnassigned) {
        setEditDatasetFolder(slot, '');
      }
    }
  }

  function updateDragVisuals(position) {
    const { slot, inPanel } = hitTestPanelPosition(position);
    if (inPanel) {
      setMainDropHighlight(false);
      if (draggedPathCount >= 3) {
        setDragHighlight(null, { highlightAllSlots: true });
      } else {
        setDragHighlight(slot, { highlightPanel: !slot && inPanel });
      }
      return;
    }
    setDragHighlight(null);
    setMainDropHighlight(hitTestMainArea(position), draggedPathCount);
  }

  // Prevent browser/WebView2 default drag-drop navigation or text insertion.
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('drop', (e) => { e.preventDefault(); });

  try {
    getCurrentWebview().onDragDropEvent(async (event) => {
      const payload = event?.payload;
      if (!payload) return;

      if (payload.type === 'leave') {
        dragCheckSeq += 1;
        draggedPathCount = 0;
        setDragHighlight(null);
        setMainDropHighlight(false);
        return;
      }

      if (payload.type === 'enter') {
        const seq = ++dragCheckSeq;
        const rawPaths = Array.isArray(payload.paths)
          ? payload.paths.map(cleanPastedPath).filter(Boolean)
          : [];
        draggedPathCount = 0;
        if (rawPaths.length === 0) {
          setDragHighlight(null);
          setMainDropHighlight(false);
          return;
        }
        const dirs = await invoke('resolve_dropped_folders', { paths: rawPaths }).catch(() => []);
        if (seq !== dragCheckSeq) return;
        draggedPathCount = dirs.length;
        updateDragVisuals(payload.position);
        return;
      }

      if (payload.type === 'over') {
        updateDragVisuals(payload.position);
        return;
      }

      if (payload.type === 'drop') {
        dragCheckSeq += 1;
        const { slot, inPanel } = hitTestPanelPosition(payload.position);
        const inMain = !inPanel && hitTestMainArea(payload.position);
        draggedPathCount = 0;
        setDragHighlight(null);
        setMainDropHighlight(false);

        const rawPaths = Array.isArray(payload.paths)
          ? payload.paths.map(cleanPastedPath).filter(Boolean)
          : [];
        if (rawPaths.length === 0 || (!slot && !inPanel && !inMain)) return;

        const dirs = await invoke('resolve_dropped_folders', { paths: rawPaths }).catch(() => []);
        if (dirs.length === 0) return;

        if (slot || inPanel) {
          lastError = null;
          if (dirs.length >= 3) {
            assignMultipleDroppedFolders(dirs.slice(0, 3));
          } else if (dirs.length === 2) {
            const ordered = [...dirs].sort((a, b) =>
              folderSortCollator.compare(folderNameOf(a), folderNameOf(b)),
            );
            const startIdx = slot ? Math.max(0, EDIT_DATASET_SLOTS.indexOf(slot)) : 0;
            const targetSlots = EDIT_DATASET_SLOTS.slice(startIdx).concat(
              EDIT_DATASET_SLOTS.slice(0, startIdx),
            );
            for (let i = 0; i < ordered.length; i += 1) {
              setEditDatasetFolder(targetSlots[i], ordered[i]);
            }
          } else if (slot) {
            setEditDatasetFolder(slot, dirs[0]);
          } else {
            const firstEmpty = EDIT_DATASET_SLOTS.find((s) => !editDatasetFolders[s]?.trim());
            if (!firstEmpty) return;
            setEditDatasetFolder(firstEmpty, dirs[0]);
          }
          await applyModeChange({ forceReload: true });
          return;
        }

        if (inMain) {
          closeViewerIfOpen();
          lastError = null;
          if (dirs.length === 1) {
            closePanel();
            await loadFolder(dirs[0]);
          } else if (dirs.length >= 3) {
            assignMultipleDroppedFolders(dirs.slice(0, 3), { clearUnassigned: true });
            setEditDatasetEnabled(true);
            closePanel();
            await applyModeChange({ forceReload: true });
          } else {
            assignMultipleDroppedFolders(dirs, { clearUnassigned: true });
            setEditDatasetEnabled(true);
            await applyModeChange();
            openPanel();
          }
        }
      }
    }).catch((err) => console.error('editDataset onDragDropEvent', err));
  } catch (err) {
    console.error('editDataset webview drag-drop setup', err);
  }

  document.addEventListener('pointerdown', (e) => {
    if (pickingFolder || panel.hidden) return;
    if (!panel.contains(e.target) && !group.contains(e.target)) {
      closePanel();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) {
      e.preventDefault();
      closePanel({ restoreFocus: true });
    }
  });

  window.addEventListener('resize', positionPanel);

  window.addEventListener('edit-dataset-state-changed', () => {
    wasActive = isEditDatasetActive();
    lastError = null;
    lastStats = null;
    syncUI();
  });

  window.addEventListener('edit-dataset-loaded', (e) => {
    lastStats = e.detail?.stats || null;
    lastError = e.detail?.error || null;
    syncUI();
  });

  syncUI();
}
