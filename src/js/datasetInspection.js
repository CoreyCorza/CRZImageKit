import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { datasetRole, matchDataset } from './datasetMatching.js';
import { currentFolder, selectedIndices, setCurrentScanId } from './state.js';

let count = 1;
let request = 0;
let scanId = -1;
const folders = [null, null, null];
let rows = [];
const thumbnails = new Map();
let root, summary, gallery, filter, size;
let page = 0;
const PAGE_SIZE = 60;
let status, previous, next;

export const isDatasetInspection = () => count > 1;

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function syncLabels() {
  document.querySelectorAll('[data-open-slot]').forEach(btn => {
    const slot = Number(btn.dataset.openSlot);
    if (count === 1) return;
    btn.querySelector('span').textContent = `${slot + 1}: ${datasetRole(slot, count)}`;
    btn.dataset.tooltip = folders[slot] || `Load ${datasetRole(slot, count)} folder`;
    btn.classList.toggle('dataset-folder-loaded', !!folders[slot]);
  });
  const path = document.getElementById('folder-path');
  path.contentEditable = count > 1 ? 'false' : 'plaintext-only';
  path.textContent = count > 1 ? folders.slice(0, count).map((f, i) => `${datasetRole(i, count)}: ${f || 'not loaded'}`).join('  |  ') : currentFolder || '';
  path.removeAttribute('title');
  path.dataset.tooltip = count > 1 ? path.textContent : 'Paste a folder path and press Enter to load it';
}

export function setDatasetInspectionMode(value) {
  count = value;
  request++;
  scanId = -1;
  document.activeElement?.blur();
  selectedIndices.clear();
  document.body.classList.toggle('dataset-inspection', count > 1);
  root.hidden = count === 1;
  // Hidden editing tools cannot receive keyboard focus in inspection mode.
  for (const id of ['grid-container', 'side-panel', 'toolpanel', 'autocaption-dock']) {
    document.getElementById(id).inert = count > 1;
  }
  syncLabels();
  document.getElementById('btn-group').classList.toggle('has-refresh', count > 1 || !!currentFolder);
  if (count > 1) {
    setCurrentScanId(-1);
    refreshDatasetInspection();
  }
}

export async function loadDatasetSlot(slot, folder) {
  if (slot < 0 || slot >= count) return;
  folders[slot] = folder;
  syncLabels();
  await refreshDatasetInspection();
}

export async function refreshDatasetInspection() {
  const version = ++request;
  scanId = -1;
  rows = [];
  thumbnails.clear();
  page = 0;
  render();
  const activeFolders = folders.slice(0, count);
  if (!activeFolders.some(Boolean)) {
    summary.textContent = 'Load the control and target folders above. Images match by filename without extension; captions come from the target folder.';
    return;
  }
  summary.textContent = 'Reading dataset and target captions…';
  try {
    const data = await invoke('scan_inspection_dataset', { folders: activeFolders });
    if (version !== request || count === 1) return;
    scanId = data.scan_id;
    rows = matchDataset(data.slots, data.captions, data.caption_errors);
    render();
    const entries = data.slots.flat().map((entry, index) => ({ ...entry, index }));
    await invoke('start_thumbnails', { scanId, entries, highRes: true, force: false });
  } catch (error) {
    if (version !== request) return;
    summary.textContent = `Could not inspect dataset: ${error}`;
  }
}

function applyThumbnail(img) {
  const path = img.dataset.source;
  if (!thumbnails.has(path)) return;
  const thumb = thumbnails.get(path);
  if (thumb) {
    img.src = convertFileSrc(thumb);
    img.alt = img.dataset.filename;
  } else {
    img.alt = `Could not decode image: ${img.dataset.filename}`;
    img.closest('.dataset-image').classList.add('dataset-problem');
  }
}

function render() {
  if (!gallery) return;
  const problems = rows.filter(row => row.issues.length);
  const selected = filter.checked ? problems : rows;
  const pages = Math.max(1, Math.ceil(selected.length / PAGE_SIZE));
  page = Math.min(page, pages - 1);
  const unloaded = folders.slice(0, count).flatMap((folder, slot) => folder ? [] : [datasetRole(slot, count)]);
  summary.textContent = `${rows.length} sets · ${problems.length} with missing images, duplicate names or caption issues. Matched by filename stem; captions from Target (folder ${count}).${unloaded.length ? ` Still to load: ${unloaded.join(', ')}.` : ''}`;
  status.textContent = `${selected.length ? page * PAGE_SIZE + 1 : 0}–${Math.min((page + 1) * PAGE_SIZE, selected.length)} of ${selected.length}`;
  previous.disabled = page === 0;
  next.disabled = page >= pages - 1;
  gallery.replaceChildren();
  gallery.style.setProperty('--dataset-columns', count);
  for (const row of selected.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)) {
    const card = element('article', 'dataset-card');
    card.append(element('h3', '', row.stem));
    const strip = element('div', 'dataset-images');
    row.images.forEach((images, slot) => {
      const column = element('div', 'dataset-image');
      column.append(element('div', 'dataset-role', datasetRole(slot, count)));
      if (!images.length) column.append(element('div', 'dataset-missing', folders[slot] ? 'Missing image' : 'Folder not loaded'));
      for (const entry of images) {
        const img = element('img', '');
        img.dataset.source = entry.path;
        img.dataset.filename = entry.filename;
        img.alt = `Loading ${entry.filename}…`;
        img.loading = 'lazy';
        img.addEventListener('error', () => { img.alt = `Cannot display ${entry.filename}`; });
        applyThumbnail(img);
        column.append(img, element('div', 'dataset-filename', entry.filename));
        column.dataset.tooltip = entry.path;
      }
      strip.append(column);
    });
    card.append(strip, element('div', 'dataset-caption-label', 'Target edit instruction (.txt)'));
    const caption = element('div', 'dataset-caption', row.caption ?? 'No target caption available');
    caption.tabIndex = 0;
    card.append(caption);
    if (row.issues.length) card.append(element('div', 'dataset-problem', row.issues.join(' · ')));
    gallery.append(card);
  }
}

export async function initDatasetInspection() {
  root = element('section', 'dataset-inspector');
  root.hidden = true;
  const controls = element('div', 'dataset-controls');
  summary = element('div', 'dataset-summary');
  summary.setAttribute('role', 'status');
  const filterLabel = element('label', '');
  filter = document.createElement('input');
  filter.type = 'checkbox';
  filter.autocomplete = 'off';
  filter.addEventListener('change', () => { page = 0; render(); });
  filterLabel.append(filter, document.createTextNode(' Only sets with issues'));
  const sizeLabel = element('label', '', 'Thumbnail size ');
  size = document.createElement('input');
  size.type = 'range'; size.min = '120'; size.max = '360'; size.value = '200';
  size.autocomplete = 'off';
  size.addEventListener('input', () => root.style.setProperty('--dataset-thumb-size', `${size.value}px`));
  sizeLabel.append(size);
  previous = element('button', '', 'Previous'); next = element('button', '', 'Next');
  status = element('span', '');
  previous.addEventListener('click', () => { page--; render(); root.scrollTop = 0; });
  next.addEventListener('click', () => { page++; render(); root.scrollTop = 0; });
  controls.append(filterLabel, sizeLabel, previous, status, next);
  gallery = element('div', 'dataset-gallery');
  root.append(summary, controls, gallery);
  document.getElementById('grid-area').append(root);
  await listen('thumbnail-ready', ({ payload }) => {
    if (count === 1 || payload.scan_id !== scanId) return;
    thumbnails.set(payload.source_path, payload.thumb_path);
    for (const img of gallery.querySelectorAll('img')) {
      if (img.dataset.source === payload.source_path) applyThumbnail(img);
    }
  });
}
