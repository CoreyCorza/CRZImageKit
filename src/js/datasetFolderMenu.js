import { invoke } from '@tauri-apps/api/core';
import { currentFolder, moveToRoot } from './state.js';
import { loadFolder } from './folder.js';

export function initDatasetFolderMenu() {
  const button = document.getElementById('btn-dataset-folders');
  if (!button) return;

  const menu = document.createElement('div');
  menu.id = 'dataset-folder-menu';
  menu.className = 'dataset-folder-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Dataset subfolders');
  menu.hidden = true;
  button.setAttribute('aria-controls', menu.id);
  document.body.appendChild(menu);

  let request = 0;

  function position() {
    if (menu.hidden) return;
    const rect = button.getBoundingClientRect();
    const gap = 6;
    const edge = 8;
    menu.style.maxHeight = '';
    const naturalHeight = menu.offsetHeight;
    const below = Math.max(0, window.innerHeight - rect.bottom - gap - edge);
    const above = Math.max(0, rect.top - gap - edge);
    const placeBelow = naturalHeight <= below || (naturalHeight > above && below >= above);
    menu.style.maxHeight = `${placeBelow ? below : above}px`;
    menu.style.left = `${Math.max(8, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${placeBelow ? rect.bottom + gap : rect.top - menu.offsetHeight - gap}px`;
  }

  function close({ restoreFocus = false } = {}) {
    if (menu.hidden) return;
    request += 1;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus();
  }

  function showMessage(message) {
    const row = document.createElement('div');
    row.className = 'dataset-folder-menu__message';
    row.textContent = message;
    menu.replaceChildren(row);
    position();
  }

  async function openMenu({ focusFirst = false } = {}) {
    if (!moveToRoot) return;
    const version = ++request;
    const root = moveToRoot;
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    showMessage('Loading subfolders…');
    try {
      const folders = await invoke('list_move_destinations', { root });
      if (menu.hidden || version !== request) return;
      menu.replaceChildren();
      if (!folders.length) {
        showMessage('No subfolders found.');
        return;
      }
      for (const folder of folders) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'dataset-folder-menu__item';
        item.setAttribute('role', 'menuitem');
        item.textContent = folder.name;
        if (folder.path.toLowerCase() === currentFolder?.toLowerCase()) {
          item.setAttribute('aria-current', 'true');
        }
        item.addEventListener('click', () => {
          close();
          loadFolder(folder.path).catch(error => console.error('loadFolder', error));
        });
        menu.appendChild(item);
      }
      position();
      if (focusFirst) menu.querySelector('button')?.focus();
    } catch (error) {
      if (menu.hidden || version !== request) return;
      showMessage(`Could not list subfolders: ${error}`);
    }
  }

  button.addEventListener('click', () => {
    if (menu.hidden) openMenu();
    else close();
  });
  button.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    openMenu({ focusFirst: true });
  });
  menu.addEventListener('keydown', event => {
    const items = [...menu.querySelectorAll('button')];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    }
  });
  document.addEventListener('pointerdown', event => {
    if (!menu.hidden && !menu.contains(event.target) && !button.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault();
      close({ restoreFocus: true });
    }
  });
  window.addEventListener('resize', position);
  window.addEventListener('move-root-changed', () => {
    close();
    button.hidden = !moveToRoot;
  });
  button.hidden = !moveToRoot;
}
