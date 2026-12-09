import { invoke } from '@tauri-apps/api/core';
import { currentFolder, entries, interactionMode, selectedIndices, removeCaptionsForPaths, removeBookmarksForPaths, imageCountEl, emptyState, moveToRoot } from './state.js';
import { openFolder, refreshFolder } from './folder.js';
import { visibleCells, syncCellSelectStyle, removeEntriesByPaths, refreshVisibleBookmarkStyles, notifyBookmarkListeners, waitForCaptionWrite } from './grid.js';
import { openDeleteConfirmModal } from './deleteConfirmModal.js';
import { getViewerIndex, closeViewerIfOpen, viewerAdvanceAfterDelete } from './imageViewer.js';
const MENU_ID = 'app-context-menu';

let menuEl = null;
let inited = false;
let downListener = null;

function ensureMenu() {
  if (menuEl) return menuEl;
  menuEl = document.createElement('div');
  menuEl.id = MENU_ID;
  menuEl.setAttribute('role', 'menu');
  menuEl.setAttribute('aria-hidden', 'true');
  menuEl.hidden = true;
  document.body.appendChild(menuEl);
  return menuEl;
}

function hideMenu() {
  if (!menuEl) return;
  menuEl.hidden = true;
  menuEl.classList.remove('is-open');
  menuEl.setAttribute('aria-hidden', 'true');
  menuEl.replaceChildren();
  menuEl.removeAttribute('style');
  if (downListener) {
    document.removeEventListener('pointerdown', downListener, true);
    downListener = null;
  }
}

function positionMenu(x, y) {
  if (!menuEl) return;
  const pad = 8;
  const w = menuEl.offsetWidth;
  const h = menuEl.offsetHeight;
  let left = x;
  let top = y;
  if (left + w > window.innerWidth - pad) {
    left = window.innerWidth - w - pad;
  }
  if (top + h > window.innerHeight - pad) {
    top = window.innerHeight - h - pad;
  }
  if (left < pad) left = pad;
  if (top < pad) top = pad;
  menuEl.style.left = `${left}px`;
  menuEl.style.top = `${top}px`;
}

function addMenuItem(container, label, onActivate, { danger } = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'app-context-menu__item' + (danger ? ' app-context-menu__item--danger' : '');
  b.setAttribute('role', 'menuitem');
  b.textContent = label;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    onActivate();
    hideMenu();
  });
  container.appendChild(b);
  return b;
}

async function runMoveForPath(path, root, destination) {
  try {
    await waitForCaptionWrite(path);
    await invoke('move_image_to_subdir', { path, root, destination });
    if (!entries.some((entry) => entry.path === path)) return;
    removeCaptionsForPaths([path]);
    removeBookmarksForPaths([path]);
    removeEntriesByPaths([path]);
    refreshVisibleBookmarkStyles();
    notifyBookmarkListeners();
    if (entries.length) {
      imageCountEl.textContent = `${entries.length} images`;
    } else {
      imageCountEl.textContent = '';
      imageCountEl.classList.remove('visible');
      emptyState.classList.remove('hidden');
      emptyState.querySelector('.empty-state-text').textContent = 'No images found in this folder';
    }
  } catch (error) {
    window.alert(`Could not move image: ${error}`);
  }
}

function addMoveToSection(container, path, x, y) {
  const root = moveToRoot;
  const heading = document.createElement('div');
  heading.className = 'app-context-menu__section-title';
  heading.textContent = 'Move to';
  container.appendChild(heading);
  const list = document.createElement('div');
  list.className = 'app-context-menu__destinations';
  container.appendChild(list);
  if (!root) {
    list.textContent = 'Choose a folder in Settings first';
    return;
  }
  list.textContent = 'Loading folders…';
  invoke('list_move_destinations', { root }).then((destinations) => {
    if (!list.isConnected || menuEl?.hidden) return;
    list.replaceChildren();
    if (destinations.length === 0) {
      list.textContent = 'No subfolders found';
    } else {
      heading.textContent = `Move to (${destinations.length})`;
      const rowHeight = 24;
      const availableHeight = window.innerHeight - list.offsetTop - 24;
      const maxRows = Math.max(1, Math.floor(availableHeight / rowHeight));
      const rows = Math.min(maxRows, destinations.length);
      const columns = Math.ceil(destinations.length / rows);
      const columnGap = 8;
      const menuPadding = 30;
      const columnWidth = Math.max(120, Math.min(240,
        Math.floor((window.innerWidth - 16 - menuPadding - columnGap * (columns - 1)) / columns)
      ));
      list.style.setProperty('--move-rows', rows);
      list.style.setProperty('--move-columns', columns);
      list.style.setProperty('--move-column-width', `${columnWidth}px`);
      container.style.width = `${Math.min(window.innerWidth - 16,
        columns * columnWidth + (columns - 1) * columnGap + menuPadding)}px`;
      for (const destination of destinations) {
        const item = addMenuItem(list, destination.name, () => runMoveForPath(path, root, destination.path));
        item.title = destination.name;
      }
    }
    requestAnimationFrame(() => { if (list.isConnected) positionMenu(x, y); });
  }).catch((error) => {
    if (!list.isConnected || menuEl?.hidden) return;
    list.textContent = `Could not read folders: ${error}`;
  });
}

function addSeparator(container) {
  const s = document.createElement('div');
  s.className = 'app-context-menu__sep';
  s.setAttribute('role', 'separator');
  container.appendChild(s);
}

function showMenuAt(clientX, clientY, build) {
  hideMenu();
  const m = ensureMenu();
  m.hidden = false;
  m.replaceChildren();
  build(m, clientX, clientY);
  m.classList.add('is-open');
  m.setAttribute('aria-hidden', 'false');
  m.style.left = '0px';
  m.style.top = '0px';
  requestAnimationFrame(() => {
    positionMenu(clientX, clientY);
  });

  downListener = (pe) => {
    if (menuEl && !menuEl.contains(pe.target)) {
      hideMenu();
      // Swallow the click that this dismiss press produces so it only closes the
      // menu and doesn't also trigger what's underneath (e.g. closing the viewer).
      const swallowClick = (ce) => {
        ce.stopPropagation();
        ce.preventDefault();
      };
      document.addEventListener('click', swallowClick, true);
      setTimeout(() => document.removeEventListener('click', swallowClick, true), 0);
    }
  };
  setTimeout(() => {
    document.addEventListener('pointerdown', downListener, true);
  }, 0);

  const first = m.querySelector('button[role="menuitem"]');
  if (first) first.focus({ preventScroll: true });
}

function allowNativeContextMenu(target) {
  if (!target) return false;
  if (target.closest('input, textarea, [contenteditable="true"]')) {
    return true;
  }
  if (target.closest('select, option')) {
    return true;
  }
  return false;
}

function onContextMenu(e) {
  if (allowNativeContextMenu(e.target)) {
    return;
  }
  if (e.target.closest(`#${MENU_ID}`)) {
    e.preventDefault();
    return;
  }
  e.preventDefault();

  const viewerIdx = getViewerIndex();
  if (viewerIdx >= 0 && e.target.closest?.('#image-viewer')) {
    const path = entries[viewerIdx]?.path;
    if (path) {
      showMenuAt(e.clientX, e.clientY, (m) => {
        addMenuItem(m, 'Show in File Explorer', () => {
          invoke('reveal_in_explorer', { path }).catch(() => {});
        });
        addMenuItem(m, 'Copy file path', async () => {
          try { await navigator.clipboard.writeText(path); } catch {}
        });
        addSeparator(m);
        addMenuItem(m, 'Delete image…', async () => {
          await runDeleteForPaths([path]);
          viewerAdvanceAfterDelete();
        }, { danger: true });
      });
      return;
    }
  }

  const cell = e.target.closest?.('.thumb-cell');
  if (cell) {
    const i = +cell.dataset.index;
    if (!Number.isNaN(i) && entries[i]) {
      const path = entries[i].path;
      showMenuAt(e.clientX, e.clientY, (m, x, y) => {
        addMenuItem(m, 'Show in File Explorer', () => {
          invoke('reveal_in_explorer', { path }).catch(() => {});
        });
        addMenuItem(m, 'Copy file path', async () => {
          try {
            await navigator.clipboard.writeText(path);
          } catch {
            // ignore
          }
        });
        if (interactionMode === 'select') {
          const sel = selectedIndices.has(i);
          addSeparator(m);
          addMenuItem(m, sel ? 'Deselect' : 'Select', () => {
            if (sel) {
              selectedIndices.delete(i);
            } else {
              selectedIndices.add(i);
            }
            const c = visibleCells.get(i);
            if (c) syncCellSelectStyle(c);
          });
        }
        addSeparator(m);
        const delLabel =
          interactionMode === 'select' && selectedIndices.size > 0
            ? `Delete selected (${selectedIndices.size})…`
            : 'Delete image…';
        addMenuItem(
          m,
          delLabel,
          () => {
            runDeleteForPaths(collectPathsToDelete(i));
          },
          { danger: true }
        );
        addSeparator(m);
        addMoveToSection(m, path, x, y);
      });
      return;
    }
  }

  showMenuAt(e.clientX, e.clientY, (m) => {
    addMenuItem(m, 'Open folder…', () => {
      openFolder();
    });
    if (currentFolder) {
      addMenuItem(m, 'Refresh', () => {
        refreshFolder();
      });
    }
  });
}

function fileNameFromPath(p) {
  const s = String(p).replace(/[/\\]+$/, '');
  const m = s.match(/[^/\\]+$/);
  return m ? m[0] : s;
}

function collectPathsToDelete(contextIndex) {
  if (interactionMode === 'select' && selectedIndices.size > 0) {
    const out = [...selectedIndices]
      .filter((i) => Number.isInteger(i) && i >= 0 && i < entries.length)
      .sort((a, b) => a - b)
      .map((i) => entries[i].path);
    return [...new Set(out)];
  }
  if (Number.isInteger(contextIndex) && contextIndex >= 0 && contextIndex < entries.length) {
    return [entries[contextIndex].path];
  }
  return [];
}

export async function runDeleteForPaths(paths) {
  if (paths.length === 0) return;
  const unique = [...new Set(paths)];
  let title = 'Delete Image?';
  let message = '';
  if (unique.length === 1) {
    const fn = fileNameFromPath(unique[0]);
    message = `Permanently delete “${fn}” and its caption .txt file if one exists? This cannot be undone.`;
  } else {
    title = 'Delete Images?';
    message = `Permanently delete ${unique.length} image files and any matching caption .txt? This cannot be undone.`;
  }
  const ok = await openDeleteConfirmModal({ title, message });
  if (!ok) return;
  try {
    const result = await invoke('delete_files', { paths: unique });
    removeCaptionsForPaths(unique);
    removeBookmarksForPaths(unique);
    const failed = result?.failed ?? [];
    const failedPaths = new Set();
    if (Array.isArray(failed) && failed.length > 0) {
      for (const line of failed) {
        console.error(String(line));
        const sep = String(line).indexOf(' — ');
        failedPaths.add(sep > 0 ? String(line).slice(0, sep) : String(line).trim());
      }
    }
    const actuallyDeleted = unique.filter((p) => !failedPaths.has(p));
    if (actuallyDeleted.length > 0) {
      removeEntriesByPaths(actuallyDeleted);
      refreshVisibleBookmarkStyles();
      notifyBookmarkListeners();
      if (entries.length > 0) {
        imageCountEl.textContent = `${entries.length} images`;
      } else {
        imageCountEl.textContent = '';
        imageCountEl.classList.remove('visible');
        emptyState.classList.remove('hidden');
        emptyState.querySelector('.empty-state-text').textContent = 'No images found in this folder';
      }
    }
  } catch (e) {
    console.error('delete_files', e);
  }
}

function onScrollOrResize() {
  hideMenu();
}

function onKeyDown(e) {
  if (e.key === 'Escape' && menuEl?.classList.contains('is-open')) {
    e.preventDefault();
    hideMenu();
  }
}

export function initContextMenu() {
  if (inited) return;
  inited = true;
  ensureMenu();
  document.addEventListener('contextmenu', onContextMenu, true);
  window.addEventListener('scroll', onScrollOrResize, true);
  window.addEventListener('resize', onScrollOrResize);
  window.addEventListener('blur', onScrollOrResize);
  document.addEventListener('keydown', onKeyDown, true);
}
