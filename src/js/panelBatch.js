import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { readFile, writeFile, remove, mkdir, rename, exists } from '@tauri-apps/plugin-fs';
import {
  currentFolder, currentScanId, highResThumbs,
  entries, interactionMode, selectedIndices,
  thumbPaths, thumbDims,
  isEditDatasetActive, editDatasetFolders, editDatasetSuffixes,
  moveToRoot,
} from './state.js';
import { refreshFolder, softRescan } from './folder.js';
import { refreshCheckGridOverlay, visibleCells } from './grid.js';
import { renameWithAffixes } from './filenameAffixes.js';
import { EDIT_DATASET_SLOTS, EDIT_DATASET_SLOT_LABELS } from './editDatasetMatching.js';
import { renameEditDatasetTriplets } from './editDatasetRename.js';
import { setUtilitiesLogNotice } from './autocaption.js';

let consoleTaskActive = false;
let cancelAffixTask = null;
let els = null;
function ensureTaskLogVisible() {
  setUtilitiesLogNotice(true);
}

function logLine(msg) {
  if (!els?.out) return;
  ensureTaskLogVisible();
  const row = document.createElement('div');
  row.className = 'panel-log-line';
  row.textContent = msg;
  els.out.appendChild(row);
  els.out.scrollTop = els.out.scrollHeight;
}

function logSummaryLine(msg) {
  if (!els?.out) return;
  ensureTaskLogVisible();
  const row = document.createElement('div');
  row.className = 'panel-log-line panel-log-line--summary';
  row.textContent = msg;
  els.out.appendChild(row);
  els.out.scrollTop = els.out.scrollHeight;
}

function setTaskProgress(percent) {
  if (!els?.fill) return;
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  els.fill.style.transform = `scaleX(${p / 100})`;
}

function setClearForTask(running) {
  if (!els?.clearBtn) return;
  consoleTaskActive = running;
  if (running) {
    els.clearBtn.textContent = 'Cancel';
    els.clearBtn.classList.add('panel-task-cancel');
    els.clearBtn.setAttribute('aria-label', 'Cancel current task');
  } else {
    els.clearBtn.textContent = 'Clear';
    els.clearBtn.classList.remove('panel-task-cancel');
    els.clearBtn.setAttribute('aria-label', 'Clear log');
  }
}

function beginTask() {
  ensureTaskLogVisible();
  if (els?.out) els.out.textContent = '';
  setClearForTask(true);
  if (els?.progressWrap) {
    els.progressWrap.hidden = false;
    els.progressWrap.setAttribute('aria-hidden', 'false');
  }
  setTaskProgress(0);
}

function endTask() {
  setClearForTask(false);
  setTaskProgress(100);
  setTimeout(() => {
    if (els?.progressWrap) {
      els.progressWrap.hidden = true;
      els.progressWrap.setAttribute('aria-hidden', 'true');
    }
    setTaskProgress(0);
  }, 140);
}

function logTaskInvokeError(prefix, err) {
  const msg = String(err);
  if (msg.includes('Cancelled')) {
    logLine('Task cancelled.');
    return;
  }
  logLine(`${prefix}: ${err}`);
}

function logLineFromPluginProgress(raw) {
  if (raw == null) return;
  let line;
  if (typeof raw === 'string') {
    try {
      const o = JSON.parse(raw);
      line = o?.line;
    } catch {
      line = raw;
    }
  } else if (typeof raw === 'object') {
    line = raw.line;
  }
  if (line != null && line !== '') logLine(String(line));
}

function parseTaskProgressPercent(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof obj !== 'object' || obj === null) return null;
  const nested = obj.payload;
  const bag = nested != null && typeof nested === 'object' ? nested : obj;
  const p = bag.percent;
  return typeof p === 'number' && Number.isFinite(p) ? p : null;
}

function fileNameFromPath(p) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

function coerceFailedPathEntry(fp) {
  if (fp == null) return '';
  if (typeof fp === 'string') return fp;
  if (typeof fp === 'object' && typeof fp.path === 'string') return fp.path;
  return String(fp);
}

function explorerLinkLabel(rawPath) {
  const s = coerceFailedPathEntry(rawPath).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\uFEFF]/g, '').trim();
  const base = fileNameFromPath(s).replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  const label = (base || s || 'Show in Explorer').trim();
  return label.length > 0 ? label : 'Show in Explorer';
}

function logSummaryExplorerLink(fullPath) {
  if (!els?.out) return;
  ensureTaskLogVisible();
  const pathForInvoke = coerceFailedPathEntry(fullPath).trim();
  const row = document.createElement('div');
  row.className = 'panel-log-line panel-log-line--summary panel-log-line--failed-file';
  row.appendChild(document.createTextNode('Failed — '));
  const link = document.createElement('a');
  link.className = 'panel-log-link-explorer';
  link.href = '#';
  link.setAttribute('dir', 'ltr');
  link.textContent = explorerLinkLabel(pathForInvoke);
  link.setAttribute('data-tooltip', `${pathForInvoke}\nShow in File Explorer`);
  link.addEventListener('click', (ev) => {
    ev.preventDefault();
    invoke('reveal_in_explorer', { path: pathForInvoke }).catch((e) => logLine(String(e)));
  });
  row.appendChild(link);
  els.out.appendChild(row);
  els.out.scrollTop = els.out.scrollHeight;
}

function appendDuplicateThumbnailsRow(group) {
  if (!els?.out || !Array.isArray(group) || group.length === 0) return;
  ensureTaskLogVisible();
  const row = document.createElement('div');
  row.className = 'panel-log-line panel-dup-group';
  const thumbs = document.createElement('div');
  thumbs.className = 'panel-dup-thumbs';
  for (const raw of group) {
    const pathForInvoke = coerceFailedPathEntry(raw).trim();
    if (!pathForInvoke) continue;
    const img = document.createElement('img');
    img.className = 'panel-dup-thumb';
    img.alt = fileNameFromPath(pathForInvoke);
    img.setAttribute('data-tooltip', `${pathForInvoke}\nShow in File Explorer`);
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = convertFileSrc(pathForInvoke);
    img.addEventListener('click', (ev) => {
      ev.preventDefault();
      invoke('reveal_in_explorer', { path: pathForInvoke }).catch((e) => logLine(String(e)));
    });
    thumbs.appendChild(img);
  }
  if (!thumbs.childElementCount) return;
  row.appendChild(thumbs);
  els.out.appendChild(row);
  els.out.scrollTop = els.out.scrollHeight;
}

function logSummaryDuplicateDeleteAction(paths) {
  if (!paths || paths.length === 0) return;
  ensureTaskLogVisible();
  const row = document.createElement('div');
  row.className = 'panel-log-line panel-log-line--summary';
  row.appendChild(document.createTextNode('Summary — '));
  const link = document.createElement('a');
  link.className = 'panel-log-link-delete-dupes';
  link.href = '#';
  link.textContent = 'Delete duplicates?';
  link.setAttribute('data-tooltip', `Remove ${paths.length} file(s); one image per group is kept (first name A–Z).`);
  link.addEventListener('click', (ev) => {
    ev.preventDefault();
    const n = paths.length;
    const ok = window.confirm(
      `Delete ${n} duplicate file(s)? Keeps one file per similar group (first file name, A–Z). This cannot be undone.`
    );
    if (!ok) return;
    invoke('delete_files', { paths })
      .then((res) => {
        const deleted = Number(res?.deleted ?? 0);
        const failed = res?.failed ?? [];
        logSummaryLine(`Summary — Deleted duplicate file(s): ${deleted}`);
        if (Array.isArray(failed) && failed.length > 0) {
          for (const line of failed) logLine(String(line));
        }
        refreshFolder().catch(() => {});
      })
      .catch((e) => logLine(String(e)));
  });
  row.appendChild(link);
  els.out.appendChild(row);
  els.out.scrollTop = els.out.scrollHeight;
}

function joinFolderFile(folder, fileName) {
  if (!folder || fileName == null || fileName === '') return '';
  const sep = folder.includes('\\') ? '\\' : '/';
  return `${folder.replace(/[/\\]+$/, '')}${sep}${String(fileName).replace(/^[/\\]+/, '')}`;
}

function looksLikeImageFileName(s) {
  return /\.(jpe?g|png|gif|webp|bmp|tiff?|ico|heic|avif)$/i.test(String(s).trim());
}

function createExplorerFileLink(label, fullPath) {
  const a = document.createElement('a');
  a.className = 'panel-log-link-explorer';
  a.href = '#';
  a.setAttribute('dir', 'ltr');
  a.textContent = label;
  a.setAttribute('data-tooltip', `${fullPath}\nShow in File Explorer`);
  a.addEventListener('click', (ev) => {
    ev.preventDefault();
    invoke('reveal_in_explorer', { path: fullPath }).catch((e) => logLine(String(e)));
  });
  return a;
}

function appendCheckLogRow(nodes) {
  if (!els?.out) return;
  ensureTaskLogVisible();
  const row = document.createElement('div');
  row.className = 'panel-log-line';
  for (const n of nodes) row.appendChild(n);
  els.out.appendChild(row);
  els.out.scrollTop = els.out.scrollHeight;
}

function logLineCheckMaybeLink(line) {
  if (line == null) return;
  const s = String(line);
  const folderPath = currentFolder || '';
  if (!folderPath) {
    logLine(s);
    return;
  }
  if (s.includes('…')) {
    logLine(s);
    return;
  }
  if (s.includes('→') && s.includes('file(s)')) {
    logLine(s);
    return;
  }
  const mDash = s.match(/^(\s*·\s+)(.+?)(\s+—\s+)(.*)$/);
  if (mDash) {
    const name = mDash[2].trim();
    const full = joinFolderFile(folderPath, name);
    appendCheckLogRow([
      document.createTextNode(mDash[1]),
      createExplorerFileLink(name, full),
      document.createTextNode(`${mDash[3]}${mDash[4]}`),
    ]);
    return;
  }
  const m4 = s.match(/^(\s{4}·\s+)(.+)$/);
  if (m4) {
    const name = m4[2].trim();
    const full = joinFolderFile(folderPath, name);
    appendCheckLogRow([document.createTextNode(m4[1]), createExplorerFileLink(name, full)]);
    return;
  }
  const mIdx = s.match(/^(\s*·\s+index\s+\d+:\s*)(.+)$/);
  if (mIdx) {
    if (!els?.out) return;
    ensureTaskLogVisible();
    const parts = mIdx[2].split(',').map((x) => x.trim()).filter(Boolean);
    const row = document.createElement('div');
    row.className = 'panel-log-line';
    row.appendChild(document.createTextNode(mIdx[1]));
    for (let p = 0; p < parts.length; p += 1) {
      if (p > 0) row.appendChild(document.createTextNode(', '));
      const seg = parts[p];
      if (looksLikeImageFileName(seg)) {
        row.appendChild(createExplorerFileLink(seg, joinFolderFile(folderPath, seg)));
      } else {
        row.appendChild(document.createTextNode(seg));
      }
    }
    els.out.appendChild(row);
    els.out.scrollTop = els.out.scrollHeight;
    return;
  }
  const mPlain = s.match(/^(\s*·\s+)(.+)$/);
  if (mPlain && !s.includes('—')) {
    const rest = mPlain[2].trim();
    if (rest.includes(',')) {
      if (/^[\d,\s]+$/.test(rest)) {
        logLine(s);
        return;
      }
      if (!els?.out) return;
      ensureTaskLogVisible();
      const parts = rest.split(',').map((x) => x.trim()).filter(Boolean);
      const row = document.createElement('div');
      row.className = 'panel-log-line';
      row.appendChild(document.createTextNode(mPlain[1]));
      for (let p = 0; p < parts.length; p += 1) {
        if (p > 0) row.appendChild(document.createTextNode(', '));
        const seg = parts[p];
        if (looksLikeImageFileName(seg)) {
          row.appendChild(createExplorerFileLink(seg, joinFolderFile(folderPath, seg)));
        } else {
          row.appendChild(document.createTextNode(seg));
        }
      }
      els.out.appendChild(row);
      els.out.scrollTop = els.out.scrollHeight;
      return;
    }
    if (looksLikeImageFileName(rest)) {
      const full = joinFolderFile(folderPath, rest);
      appendCheckLogRow([document.createTextNode(mPlain[1]), createExplorerFileLink(rest, full)]);
      return;
    }
  }
  logLine(s);
}

async function logLinesYielding(lines) {
  const batch = 80;
  for (let i = 0; i < lines.length; i += batch) {
    for (let j = i; j < Math.min(i + batch, lines.length); j += 1) {
      logLine(lines[j]);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function logLinesYieldingCheck(lines, visualDupGroups = null) {
  const dupGroups = Array.isArray(visualDupGroups) ? visualDupGroups : null;
  let dupIdx = 0;
  const batch = 80;
  const groupHeaderRe = /^\s{2}Group\s+\d+:\s*$/;
  for (let i = 0; i < lines.length; i += batch) {
    for (let j = i; j < Math.min(i + batch, lines.length); j += 1) {
      const line = lines[j];
      logLineCheckMaybeLink(line);
      const s = String(line);
      if (dupGroups && dupIdx < dupGroups.length && groupHeaderRe.test(s)) {
        appendDuplicateThumbnailsRow(dupGroups[dupIdx]);
        dupIdx += 1;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function requireFolder() {
  if (!currentFolder && !isEditDatasetActive()) {
    logLine('Open a folder first.');
    return false;
  }
  return true;
}

function tripletsInScope() {
  if (interactionMode === 'select') {
    const idx = Array.from(selectedIndices).sort((a, b) => a - b);
    const selected = idx.map((i) => entries[i]).filter((e) => e?.isTriplet);
    if (selected.length === 0) return { kind: 'empty', triplets: [] };
    return { kind: 'selected', triplets: selected };
  }
  return { kind: 'all', triplets: entries.filter((e) => e?.isTriplet) };
}

function collectSlotPathsFromTriplets(triplets, slots = EDIT_DATASET_SLOTS) {
  const out = [];
  const seen = new Set();
  for (const t of triplets) {
    if (!t?.slots) continue;
    for (const slot of slots) {
      const p = t.slots[slot]?.path;
      if (!p) continue;
      const k = normalizePathKey(p);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(p);
    }
  }
  return out;
}

function syncEditDatasetUtilitiesUI(root) {
  if (!root) return;
  const editMode = isEditDatasetActive();
  const affixScopeRow = root.querySelector('#affix-scope-row');
  if (affixScopeRow) {
    affixScopeRow.hidden = !editMode;
  }
  const splitCard = root.querySelector('#panel-card-split');
  if (splitCard) {
    splitCard.classList.toggle('util-pane--disabled', editMode);
    splitCard.setAttribute('aria-disabled', editMode ? 'true' : 'false');
    for (const ctrl of splitCard.querySelectorAll('input, button, select')) {
      ctrl.disabled = editMode;
    }
  }
  const splitTab = document.getElementById('util-tab-split');
  if (splitTab) {
    splitTab.hidden = editMode;
  }
}

/** When interaction mode is select: restrict batch ops to `selectedIndices`; `empty` = none selected. */
function pathsForBatch() {
  if (interactionMode !== 'select') {
    return { kind: 'all' };
  }
  const idx = Array.from(selectedIndices).sort((a, b) => a - b);
  if (idx.length === 0) {
    return { kind: 'empty' };
  }
  const paths = idx.map((i) => entries[i]?.path).filter((p) => typeof p === 'string' && p.length > 0);
  if (paths.length === 0) {
    return { kind: 'empty' };
  }
  return { kind: 'paths', paths };
}

function normalizePathKey(p) {
  return String(p).replace(/\\/g, '/').toLowerCase();
}

function pathDirOnly(p) {
  const s = String(p);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(0, i) : '';
}

function pathDirNorm(p) {
  return normalizePathKey(pathDirOnly(p));
}

function pathsEqualNorm(a, b) {
  return normalizePathKey(a) === normalizePathKey(b);
}

function pathJoinDirFile(dir, file) {
  if (!dir) return file;
  const sep = String(dir).includes('\\') ? '\\' : '/';
  return `${String(dir).replace(/[/\\]+$/, '')}${sep}${String(file).replace(/^[/\\]+/, '')}`;
}

/** Safe single path segment under the current folder (no separators). */
function sanitizeSplitSubfolder(name) {
  let t = String(name).trim().replace(/[\\/:*?"<>|]/g, '');
  while (t.endsWith('.') || /\s$/u.test(t)) t = t.slice(0, -1).trimEnd();
  if (!t || t === '.' || t === '..') return '';
  return t;
}

/** Unmoved paths keep thumbnails by index remap after rescan. */
function buildStablePathThumbMapping(oldEntries, newEntries) {
  const oldNormToIdx = new Map();
  for (let i = 0; i < oldEntries.length; i += 1) {
    oldNormToIdx.set(normalizePathKey(oldEntries[i].path), i);
  }
  const mapping = new Map();
  for (let j = 0; j < newEntries.length; j += 1) {
    const oldIdx = oldNormToIdx.get(normalizePathKey(newEntries[j].path));
    if (oldIdx !== undefined) mapping.set(j, oldIdx);
  }
  return mapping;
}

function stemFromFileName(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

function extFromFileName(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1) : '';
}

function sortPathsByFileNameLower(paths) {
  return [...paths].sort((a, b) => {
    const fa = fileNameFromPath(a).toLowerCase();
    const fb = fileNameFromPath(b).toLowerCase();
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });
}

function formatIndexPad(n, padding) {
  if (padding === 0) return String(n);
  return String(n).padStart(padding, '0');
}

function findEntryIndexAfterConvert(oldPath, targetExt) {
  const t = String(targetExt || 'png').toLowerCase().replace(/^jpeg$/, 'jpg');
  const fn = fileNameFromPath(oldPath);
  const dirN = pathDirNorm(oldPath);
  const stem = stemFromFileName(fn);

  for (let i = 0; i < entries.length; i += 1) {
    if (pathsEqualNorm(entries[i].path, oldPath)) return i;
  }
  const def = `${stem}.${t}`.toLowerCase();
  for (let i = 0; i < entries.length; i += 1) {
    const p = entries[i].path;
    if (pathDirNorm(p) !== dirN) continue;
    if (fileNameFromPath(p).toLowerCase() === def) return i;
  }
  for (let n = 2; n <= 100000; n += 1) {
    const want = `${stem} (${n}).${t}`.toLowerCase();
    for (let j = 0; j < entries.length; j += 1) {
      const p = entries[j].path;
      if (pathDirNorm(p) !== dirN) continue;
      if (fileNameFromPath(p).toLowerCase() === want) return j;
    }
  }
  return -1;
}

function restoreSelectionAfterConvert(sourcePaths, resultExt) {
  const sorted = sortPathsByFileNameLower(sourcePaths);
  selectedIndices.clear();
  for (const op of sorted) {
    const ix = findEntryIndexAfterConvert(op, resultExt);
    if (ix >= 0) selectedIndices.add(ix);
  }
}

function restoreSelectionByPaths(pathList) {
  const sorted = sortPathsByFileNameLower(pathList);
  selectedIndices.clear();
  for (const p of sorted) {
    for (let j = 0; j < entries.length; j += 1) {
      if (pathsEqualNorm(entries[j].path, p)) {
        selectedIndices.add(j);
        break;
      }
    }
  }
}

function restoreSelectionAfterRename(sortedSourcePaths, basename, start, padding) {
  const base = String(basename).trim();
  selectedIndices.clear();
  for (let i = 0; i < sortedSourcePaths.length; i += 1) {
    const oldPath = sortedSourcePaths[i];
    const name = fileNameFromPath(oldPath);
    const ext = extFromFileName(name);
    const idxStr = formatIndexPad(start + i, padding);
    const newFile = ext ? `${base}${idxStr}.${ext}` : `${base}${idxStr}`;
    const parent = pathDirOnly(oldPath);
    const newPath = pathJoinDirFile(parent, newFile);
    for (let j = 0; j < entries.length; j += 1) {
      if (pathsEqualNorm(entries[j].path, newPath)) {
        selectedIndices.add(j);
        break;
      }
    }
  }
}

function computeRenameMappings(sortedOldPaths, basename, start, padding) {
  const base = String(basename).trim();
  const mapping = new Map();
  for (let i = 0; i < sortedOldPaths.length; i++) {
    const oldPath = sortedOldPaths[i];
    const name = fileNameFromPath(oldPath);
    const ext = extFromFileName(name);
    const idxStr = formatIndexPad(start + i, padding);
    const newFile = ext ? `${base}${idxStr}.${ext}` : `${base}${idxStr}`;
    const parent = pathDirOnly(oldPath);
    const newPath = pathJoinDirFile(parent, newFile);
    mapping.set(normalizePathKey(oldPath), normalizePathKey(newPath));
  }
  return mapping;
}

function computeConvertMappings(oldPaths, targetExt) {
  const t = String(targetExt || 'png').toLowerCase();
  const mapping = new Map();
  for (const oldPath of oldPaths) {
    const name = fileNameFromPath(oldPath);
    const stem = stemFromFileName(name);
    const parent = pathDirOnly(oldPath);
    const newFile = `${stem}.${t}`;
    const newPath = pathJoinDirFile(parent, newFile);
    mapping.set(normalizePathKey(oldPath), normalizePathKey(newPath));
  }
  return mapping;
}

function buildPathBasedThumbMapping(oldEntries, newEntries, pathMappings) {
  const newToOld = new Map();
  for (const [oldNorm, newNorm] of pathMappings) {
    newToOld.set(newNorm, oldNorm);
  }
  const oldPathToIdx = new Map();
  for (let i = 0; i < oldEntries.length; i++) {
    oldPathToIdx.set(normalizePathKey(oldEntries[i].path), i);
  }
  const mapping = new Map();
  for (let newIdx = 0; newIdx < newEntries.length; newIdx++) {
    const newNorm = normalizePathKey(newEntries[newIdx].path);
    const oldNorm = newToOld.get(newNorm) ?? newNorm;
    const oldIdx = oldPathToIdx.get(oldNorm);
    if (oldIdx !== undefined) {
      mapping.set(newIdx, oldIdx);
    }
  }
  return mapping;
}

function syncConvertSourceFilter(root) {
  const on = root.querySelector('#convert-only-source-format')?.checked;
  const wrap = root.querySelector('#convert-source-format-wrap');
  const sel = root.querySelector('#convert-source-format');
  const trigger = root.querySelector('#convert-source-format-trigger');
  if (sel) sel.disabled = !on;
  if (trigger) trigger.disabled = !on;
  if (wrap) {
    wrap.setAttribute('aria-hidden', on ? 'false' : 'true');
  }
}

function syncCheckSequenceFields(root) {
  const on = root.querySelector('#check-sequence')?.checked;
  const base = root.querySelector('#check-base');
  const pad = root.querySelector('#check-padding');
  const block = root.querySelector('#check-sequence-fields');
  if (base) base.disabled = !on;
  if (pad) pad.disabled = !on;
  if (block) {
    block.hidden = !on;
    block.setAttribute('aria-hidden', on ? 'false' : 'true');
  }
}

function syncCheckDimensionFields(root) {
  const on = root.querySelector('#check-max-longest-side')?.checked;
  const inp = root.querySelector('#check-max-longest-side-px');
  const modeSel = root.querySelector('#check-longest-side-mode');
  const block = root.querySelector('#check-dimension-fields');
  if (inp) inp.disabled = !on;
  if (modeSel) modeSel.disabled = !on;
  if (block) {
    block.hidden = !on;
    block.setAttribute('aria-hidden', on ? 'false' : 'true');
  }
}

function targetMimeAndExt(targetFormat) {
  switch (targetFormat.toLowerCase()) {
    case 'png': return { mime: 'image/png', ext: 'png', label: 'PNG' };
    case 'webp': return { mime: 'image/webp', ext: 'webp', label: 'WebP' };
    case 'jpg': case 'jpeg': return { mime: 'image/jpeg', ext: 'jpg', label: 'JPEG' };
    default: return { mime: 'image/png', ext: 'png', label: 'PNG' };
  }
}

function canvasConvertImage(bytes, srcMime, targetMime, quality) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([bytes], { type: srcMime });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const { naturalWidth: w, naturalHeight: h } = img;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      canvas.toBlob(
        (outBlob) => {
          if (!outBlob) { reject(new Error('toBlob returned null')); return; }
          outBlob.arrayBuffer().then((ab) => {
            resolve({ data: new Uint8Array(ab), width: w, height: h });
          });
        },
        targetMime,
        quality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image decode failed'));
    };
    img.src = url;
  });
}

async function runConvert(root) {
  if (!requireFolder()) return;
  const editMode = isEditDatasetActive();
  let scope;
  let allPaths;
  if (editMode) {
    const tScope = tripletsInScope();
    if (tScope.kind === 'empty') {
      logLine('Select at least one triplet (select mode is on).');
      return;
    }
    scope = { kind: tScope.kind === 'selected' ? 'paths' : 'all', paths: collectSlotPathsFromTriplets(tScope.triplets) };
    allPaths = scope.paths;
  } else {
    scope = pathsForBatch();
    if (scope.kind === 'empty') {
      logLine('Select at least one image (select mode is on).');
      return;
    }
    allPaths = scope.kind === 'paths'
      ? scope.paths
      : entries.map((e) => e.path);
  }
  const targetFormat = root.querySelector('#convert-format').value;
  const onlySourceFormat = root.querySelector('#convert-only-source-format').checked;
  const sourceFormat = root.querySelector('#convert-source-format').value;
  const { mime: targetMime, ext: targetExt, label: targetLabel } = targetMimeAndExt(targetFormat);
  const quality = targetMime === 'image/png' ? undefined : 0.92;

  beginTask();

  const paths = onlySourceFormat
    ? allPaths.filter((p) => {
        const e = p.split('.').pop().toLowerCase().replace(/^jpeg$/, 'jpg');
        const sf = sourceFormat.toLowerCase().replace(/^jpeg$/, 'jpg');
        return e === sf;
      })
    : allPaths;

  logLine(
    editMode
      ? `Starting triplet conversion → ${targetLabel} (.${targetExt}), ${paths.length} image(s) across Control 1, Control 2 & Target…`
      : `Starting conversion → ${targetLabel} (.${targetExt}), ${paths.length} file(s)…`,
  );

  let converted = 0;
  let skippedCount = 0;
  let failed = 0;
  const failedPaths = [];
  const total = paths.length;
  const CONCURRENCY = 4;
  let cursor = 0;

  async function worker() {
    while (cursor < total) {
      const i = cursor++;
      const filePath = paths[i];
      const currentExt = filePath.split('.').pop().toLowerCase().replace(/^jpeg$/, 'jpg');
      if (currentExt === targetExt) {
        skippedCount++;
        const pct = Math.round(((converted + skippedCount + failed) / total) * 100);
        setTaskProgress(pct);
        continue;
      }
      try {
        const bytes = await readFile(filePath);
        const srcMime = mimeForPath(filePath);
        const result = await canvasConvertImage(bytes, srcMime, targetMime, quality);
        const stem = stemFromFileName(fileNameFromPath(filePath));
        const dir = pathDirOnly(filePath);
        const newPath = pathJoinDirFile(dir, `${stem}.${targetExt}`);
        await writeFile(newPath, result.data);
        if (!pathsEqualNorm(filePath, newPath)) {
          await remove(filePath);
        }
        converted++;
      } catch (e) {
        failed++;
        failedPaths.push(filePath);
        logLine(`Failed: ${fileNameFromPath(filePath)} — ${e.message || e}`);
      }
      const pct = Math.round(((converted + skippedCount + failed) / total) * 100);
      setTaskProgress(pct);
    }
  }

  try {
    const workers = [];
    for (let w = 0; w < Math.min(CONCURRENCY, total); w++) workers.push(worker());
    await Promise.all(workers);

    logLine('Conversion finished.');
    logSummaryLine(`Summary — Output type: ${targetLabel} (.${targetExt})`);
    logSummaryLine(`Summary — Converted: ${converted} file(s)`);
    logSummaryLine(`Summary — Skipped (already that type): ${skippedCount} file(s)`);
    if (failed > 0) {
      logSummaryLine(`Summary — Failed: ${failed} file(s) (links open File Explorer)`);
      for (const fp of failedPaths) logSummaryExplorerLink(fp);
    }
    logSummaryLine(`Summary — Total images processed: ${total}`);

    if (editMode) {
      await refreshFolder();
    } else {
      const convertedPaths = scope.kind === 'paths' ? scope.paths : entries.map((e) => e.path);
      const convertMappings = computeConvertMappings(convertedPaths, targetExt);
      await softRescan({
        buildThumbMapping: (oldEntries, newEntries) =>
          buildPathBasedThumbMapping(oldEntries, newEntries, convertMappings),
        onEntriesLoaded: scope.kind === 'paths'
          ? () => restoreSelectionAfterConvert(scope.paths, targetExt)
          : undefined,
      });
    }
  } catch (e) {
    logTaskInvokeError('convert error', e);
  } finally {
    endTask();
  }
}

async function runRename(root) {
  if (consoleTaskActive || !requireFolder()) return;
  const basename = root.querySelector('#rename-base').value;
  const start = Number(root.querySelector('#rename-start').value);
  const padding = Number(root.querySelector('#rename-padding').value);
  if (!Number.isInteger(start) || start < 0) {
    logLine('Start number must be a non-negative integer.');
    return;
  }
  if (!Number.isInteger(padding) || padding < 0 || padding > 12) {
    logLine('Padding must be an integer from 0 to 12.');
    return;
  }
  const basePart = basename.trim() === '' ? '(no basename)' : `"${basename.trim()}"`;

  if (isEditDatasetActive()) {
    const tScope = tripletsInScope();
    if (tScope.kind === 'empty') {
      logLine('Select at least one triplet (select mode is on).');
      return;
    }
    if (tScope.triplets.length === 0) {
      logLine('No triplets to rename.');
      return;
    }
    let cancelled = false;
    cancelAffixTask = () => { cancelled = true; };
    beginTask();
    logLine(
      `Starting triplet rename (basename ${basePart}, start ${start}, padding ${padding}, ${tScope.triplets.length} triplet(s))…`,
    );
    try {
      const res = await renameEditDatasetTriplets(
        tScope.triplets,
        { basename, start, padding, suffixes: editDatasetSuffixes },
        { exists, rename },
        setTaskProgress,
        () => cancelled,
      );
      await logLinesYielding(res.lines);
      logLine('Triplet rename finished.');
      logSummaryLine(
        `Summary — Renamed ${res.tripletsRenamed} triplet(s) (${res.imagesRenamed} image(s), ${res.captionsRenamed} caption(s))`,
      );
      await refreshFolder();
    } catch (e) {
      logTaskInvokeError('Triplet rename', e);
      if (String(e).includes('could not restore:')) await refreshFolder();
    } finally {
      cancelAffixTask = null;
      endTask();
    }
    return;
  }

  const scope = pathsForBatch();
  if (scope.kind === 'empty') {
    logLine('Select at least one image (select mode is on).');
    return;
  }
  beginTask();
  if (scope.kind === 'paths') {
    logLine(`Starting rename (basename ${basePart}, start ${start}, padding ${padding}, ${scope.paths.length} selected)…`);
  } else {
    logLine(`Starting rename (basename ${basePart}, start ${start}, padding ${padding})…`);
  }
  try {
    const renamePayload = {
      folder: currentFolder,
      basename,
      start,
      padding,
    };
    if (scope.kind === 'paths') {
      renamePayload.onlyPaths = scope.paths;
    }
    const lines = await invoke('rename_images', renamePayload);
    await logLinesYielding(lines);
    logLine('Rename finished.');
    const allOldPaths = scope.kind === 'paths'
      ? sortPathsByFileNameLower(scope.paths)
      : sortPathsByFileNameLower(entries.map((e) => e.path));
    const renameMappings = computeRenameMappings(allOldPaths, basename, start, padding);
    await softRescan({
      buildThumbMapping: (oldEntries, newEntries) =>
        buildPathBasedThumbMapping(oldEntries, newEntries, renameMappings),
      onEntriesLoaded: scope.kind === 'paths'
        ? () =>
            restoreSelectionAfterRename(
              sortPathsByFileNameLower(scope.paths),
              basename,
              start,
              padding
            )
        : undefined,
    });
  } catch (e) {
    logTaskInvokeError('rename_images error', e);
  } finally {
    endTask();
  }
}

async function runAffix(root) {
  if (consoleTaskActive || !requireFolder()) return;
  const editMode = isEditDatasetActive();
  let scope;
  let paths;
  let scopeDesc = '';

  if (editMode) {
    const tScope = tripletsInScope();
    if (tScope.kind === 'empty') {
      logLine('Select at least one triplet (select mode is on).');
      return;
    }
    const affixScope = root.querySelector('#affix-scope')?.value || 'all';
    const targetSlots = affixScope === 'all' ? EDIT_DATASET_SLOTS : [affixScope];
    scopeDesc = affixScope === 'all'
      ? 'all folders'
      : EDIT_DATASET_SLOT_LABELS[affixScope] || affixScope;
    paths = collectSlotPathsFromTriplets(tScope.triplets, targetSlots);
    scope = { kind: tScope.kind === 'selected' ? 'paths' : 'all', paths };
  } else {
    scope = pathsForBatch();
    if (scope.kind === 'empty') {
      logLine('Select at least one image (select mode is on).');
      return;
    }
    paths = scope.kind === 'paths' ? scope.paths : entries.map((e) => e.path);
  }

  if (!paths.length) {
    logLine('No images to rename.');
    return;
  }
  const folder = currentFolder;
  const operation = root.querySelector('#affix-operation').value;
  let cancelled = false;
  cancelAffixTask = () => { cancelled = true; };
  beginTask();
  try {
    const mappings = await renameWithAffixes(
      paths, root.querySelector('#affix-prefix').value, root.querySelector('#affix-suffix').value,
      { exists, rename }, setTaskProgress, () => cancelled, operation,
    );
    const suffixNote = editMode ? ` (${scopeDesc})` : '';
    logLine(`Prefix / suffix ${operation === 'remove' ? 'removed from' : 'added to'} ${mappings.size} image(s)${suffixNote}.`);
    if (editMode) {
      await refreshFolder();
    } else if (currentFolder === folder) {
      const normalized = new Map([...mappings].map(([a, b]) => [normalizePathKey(a), normalizePathKey(b)]));
      await softRescan({
        buildThumbMapping: (oldEntries, newEntries) => buildPathBasedThumbMapping(oldEntries, newEntries, normalized),
        onEntriesLoaded: scope.kind === 'paths'
          ? () => restoreSelectionByPaths([...mappings.values()]) : undefined,
      });
    }
  } catch (e) {
    logLine(`Prefix / suffix: ${e.message || e}`);
    if ((editMode || currentFolder === folder) && String(e).includes('could not restore:')) await refreshFolder();
  } finally {
    cancelAffixTask = null;
    endTask();
  }
}

async function runSplit(root) {
  if (isEditDatasetActive()) return;
  if (!requireFolder()) return;
  const scope = pathsForBatch();
  if (scope.kind === 'empty') {
    logLine('Select at least one image (select mode is on).');
    return;
  }
  const suffix = String(root.querySelector('#split-suffix')?.value ?? '').trim();
  if (!suffix) {
    logLine('Enter a non-empty suffix (matched at the end of the basename).');
    return;
  }
  const folderSegment = sanitizeSplitSubfolder(root.querySelector('#split-target-folder')?.value ?? '');
  if (!folderSegment) {
    logLine('Enter a subfolder name (letters, digits, usual characters — not \\ / : * ? " < > |).');
    return;
  }

  const folderNorm = normalizePathKey(currentFolder).replace(/[/\\]+$/, '');
  const allPaths =
    scope.kind === 'paths' ? scope.paths : entries.map((e) => e.path);
  const inScope = [];
  for (const p of allPaths) {
    const dirN = normalizePathKey(pathDirOnly(p)).replace(/[/\\]+$/, '');
    if (dirN === folderNorm) inScope.push(p);
  }

  beginTask();
  const movedNormalized = [];
  try {
    if (scope.kind === 'paths') {
      logLine(`Starting split ("${suffix}" → subfolder "${folderSegment}", ${inScope.length} in scope selected)…`);
    } else {
      logLine(`Starting split ("${suffix}" → subfolder "${folderSegment}", ${inScope.length} file(s) in folder)…`);
    }

    const targetDirAbs = pathJoinDirFile(currentFolder, folderSegment);
    await mkdir(targetDirAbs, { recursive: true });

    let moved = 0;
    let skipped = 0;
    let failed = 0;
    const sorted = sortPathsByFileNameLower(inScope);
    const failedPaths = [];
    const total = sorted.length;
    const totalForProgress = total > 0 ? total : 1;

    function stemEndsWithStemSuffix(stem) {
      if (stem.length < suffix.length) return false;
      return stem.endsWith(suffix);
    }

    let iDone = 0;
    for (const filePath of sorted) {
      const fileName = fileNameFromPath(filePath);
      const stem = stemFromFileName(fileName);
      const ext = extFromFileName(fileName);
      if (!stemEndsWithStemSuffix(stem)) {
        skipped++;
        iDone++;
        setTaskProgress(Math.round((iDone / totalForProgress) * 100));
        continue;
      }
      const newStem = stem.slice(0, stem.length - suffix.length);
      if (!newStem) {
        skipped++;
        logLine(`Skipped (empty basename if suffix removed): ${fileName}`);
        iDone++;
        setTaskProgress(Math.round((iDone / totalForProgress) * 100));
        continue;
      }
      const destName = ext ? `${newStem}.${ext}` : newStem;
      const destAbs = pathJoinDirFile(targetDirAbs, destName);

      try {
        if (await exists(destAbs)) {
          skipped++;
          logLine(`Skipped (already exists): ${folderSegment}/${destName}`);
          iDone++;
          setTaskProgress(Math.round((iDone / totalForProgress) * 100));
          continue;
        }
        await rename(filePath, destAbs);
        moved++;
        movedNormalized.push(normalizePathKey(filePath));

        const sidecarSrc = pathJoinDirFile(pathDirOnly(filePath), `${stem}.txt`);
        if (await exists(sidecarSrc)) {
          const sidecarDest = pathJoinDirFile(targetDirAbs, `${newStem}.txt`);
          if (await exists(sidecarDest)) {
            logLine(`Caption ${newStem}.txt already in subfolder — left ${stem}.txt in place`);
          } else {
            await rename(sidecarSrc, sidecarDest);
          }
        }
      } catch (e) {
        failed++;
        failedPaths.push(filePath);
        logLine(`Failed: ${fileName} — ${e.message || e}`);
      }
      iDone++;
      setTaskProgress(Math.round((iDone / totalForProgress) * 100));
    }

    logLine('Split finished.');
    logSummaryLine(`Summary — Moved and renamed (suffix removed): ${moved} file(s)`);
    logSummaryLine(`Summary — Skipped: ${skipped} file(s)`);
    if (failed > 0) {
      logSummaryLine(`Summary — Failed: ${failed} file(s) (links open File Explorer)`);
      for (const fp of failedPaths) logSummaryExplorerLink(fp);
    }
    logSummaryLine(`Summary — Total inspected: ${total}`);

    const movedSet = new Set(movedNormalized);
    await softRescan({
      buildThumbMapping: buildStablePathThumbMapping,
      onEntriesLoaded:
        scope.kind === 'paths' && interactionMode === 'select'
          ? () => {
              const keep = scope.paths.filter((p) => !movedSet.has(normalizePathKey(p)));
              restoreSelectionByPaths(keep);
            }
          : undefined,
    });
  } catch (e) {
    logTaskInvokeError('split error', e);
  } finally {
    endTask();
  }
}

async function runCleanup() {
  if (!requireFolder()) return;
  const editMode = isEditDatasetActive();
  beginTask();
  try {
    if (editMode) {
      logLine('Scanning Control 1, Control 2, and Target for orphaned caption files (.txt with no matching image)…');
      const seenFolders = new Set();
      const orphanItems = [];
      for (const slot of EDIT_DATASET_SLOTS) {
        const folder = editDatasetFolders[slot]?.trim();
        if (!folder) continue;
        const norm = normalizePathKey(folder);
        if (seenFolders.has(norm)) continue;
        seenFolders.add(norm);
        const found = await invoke('find_orphan_captions', { folder });
        if (Array.isArray(found)) {
          for (const p of found) {
            orphanItems.push({ slot, path: p });
          }
        }
      }
      if (orphanItems.length === 0) {
        logLine('No orphaned caption files found across Edit Dataset folders — all clean.');
        logSummaryLine('Summary — Deleted: 0 file(s)');
        return;
      }
      logLine(`Found ${orphanItems.length} orphaned caption file(s):`);
      for (const item of orphanItems) {
        logLine(`  · [${EDIT_DATASET_SLOT_LABELS[item.slot]}] ${fileNameFromPath(item.path)}`);
      }
      const ok = window.confirm(
        `Delete ${orphanItems.length} orphaned caption file(s) across your Edit Dataset folders? These .txt files have no image with a matching name. This cannot be undone.`
      );
      if (!ok) {
        logLine('Cancelled — nothing deleted.');
        return;
      }
      const res = await invoke('delete_files', { paths: orphanItems.map((i) => i.path) });
      const deleted = Number(res?.deleted ?? 0);
      const failed = res?.failed ?? [];
      logSummaryLine(`Summary — Deleted orphaned caption file(s): ${deleted}`);
      if (Array.isArray(failed) && failed.length > 0) {
        logSummaryLine(`Summary — Failed: ${failed.length} file(s) (links open File Explorer)`);
        for (const fp of failed) logSummaryExplorerLink(fp);
      }
      await refreshFolder().catch(() => {});
      return;
    }

    logLine('Scanning for orphaned caption files (.txt with no image of the same name)…');
    const orphans = await invoke('find_orphan_captions', { folder: currentFolder });
    if (!Array.isArray(orphans) || orphans.length === 0) {
      logLine('No orphaned caption files found — folder is clean.');
      logSummaryLine('Summary — Deleted: 0 file(s)');
      return;
    }
    logLine(`Found ${orphans.length} orphaned caption file(s):`);
    for (const p of orphans) logLine(`  · ${fileNameFromPath(p)}`);
    const ok = window.confirm(
      `Delete ${orphans.length} orphaned caption file(s)? These .txt files have no image with a matching name. This cannot be undone.`
    );
    if (!ok) {
      logLine('Cancelled — nothing deleted.');
      return;
    }
    const res = await invoke('delete_files', { paths: orphans });
    const deleted = Number(res?.deleted ?? 0);
    const failed = res?.failed ?? [];
    logSummaryLine(`Summary — Deleted orphaned caption file(s): ${deleted}`);
    if (Array.isArray(failed) && failed.length > 0) {
      logSummaryLine(`Summary — Failed: ${failed.length} file(s) (links open File Explorer)`);
      for (const fp of failed) logSummaryExplorerLink(fp);
    }
    await refreshFolder().catch(() => {});
  } catch (e) {
    logTaskInvokeError('cleanup error', e);
  } finally {
    endTask();
  }
}

function mimeForPath(filePath) {
  const ext = filePath.split('.').pop().toLowerCase();
  switch (ext) {
    case 'png': return 'image/png';
    case 'webp': return 'image/webp';
    case 'gif': return 'image/gif';
    case 'bmp': return 'image/bmp';
    default: return 'image/jpeg';
  }
}

function canvasResizeImage(bytes, mime, maxPx) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const { naturalWidth: w, naturalHeight: h } = img;
      const longest = Math.max(w, h);
      if (longest <= maxPx) {
        resolve({ skipped: true, width: w, height: h });
        return;
      }
      const scale = maxPx / longest;
      const nw = Math.round(w * scale);
      const nh = Math.round(h * scale);
      const canvas = document.createElement('canvas');
      canvas.width = nw;
      canvas.height = nh;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, nw, nh);
      const quality = mime === 'image/png' ? undefined : 0.92;
      canvas.toBlob(
        (outBlob) => {
          if (!outBlob) { reject(new Error('toBlob returned null')); return; }
          outBlob.arrayBuffer().then((ab) => {
            resolve({ skipped: false, data: new Uint8Array(ab), width: nw, height: nh });
          });
        },
        mime,
        quality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image decode failed'));
    };
    img.src = url;
  });
}

async function syncResizeAllSubdirsToggle(root) {
  const row = root.querySelector('#resize-all-subdirs-row');
  const cb = root.querySelector('#resize-all-subdirs');
  const label = root.querySelector('#resize-all-subdirs-label');
  if (!row || !cb) return;
  if (!moveToRoot) {
    row.hidden = true;
    cb.checked = false;
    return;
  }
  const activeRoot = moveToRoot;
  try {
    const folders = await invoke('list_move_destinations', { root: activeRoot });
    if (activeRoot !== moveToRoot) return;
    if (Array.isArray(folders) && folders.length > 0) {
      row.hidden = false;
      if (label) {
        const rootName = fileNameFromPath(activeRoot.replace(/[/\\]+$/, '')) || activeRoot;
        label.textContent = `All subfolders in ${rootName} (${folders.length})`;
      }
    } else {
      row.hidden = true;
      cb.checked = false;
    }
  } catch {
    if (activeRoot !== moveToRoot) return;
    row.hidden = true;
    cb.checked = false;
  }
}

async function runResize(root) {
  const maxPx = parseInt(root.querySelector('#resize-max-px')?.value, 10);
  if (!Number.isInteger(maxPx) || maxPx < 1) {
    logLine('Max longest side must be an integer ≥ 1.');
    return;
  }
  const allSubdirs = Boolean(
    moveToRoot
    && !root.querySelector('#resize-all-subdirs-row')?.hidden
    && root.querySelector('#resize-all-subdirs')?.checked,
  );
  const editMode = !allSubdirs && isEditDatasetActive();
  let paths;
  let subdirCount = 0;

  if (allSubdirs) {
    try {
      const res = await invoke('list_images_in_subdirs', { root: moveToRoot });
      paths = Array.isArray(res?.paths) ? res.paths : [];
      subdirCount = Number(res?.subdirCount ?? 0);
    } catch (e) {
      logLine(`Could not list subfolder images: ${e}`);
      return;
    }
    if (paths.length === 0) {
      logLine(`No images found in subfolders of ${moveToRoot}.`);
      return;
    }
  } else {
    if (!requireFolder()) return;
    if (editMode) {
      const tScope = tripletsInScope();
      if (tScope.kind === 'empty') {
        logLine('Select at least one triplet (select mode is on).');
        return;
      }
      paths = collectSlotPathsFromTriplets(tScope.triplets);
    } else {
      const scope = pathsForBatch();
      if (scope.kind === 'empty') {
        logLine('Select at least one image (select mode is on).');
        return;
      }
      paths = scope.kind === 'paths'
        ? scope.paths
        : entries.map((e) => e.path);
    }
  }
  beginTask();
  logLine(
    allSubdirs
      ? `Starting resize (max longest side ${maxPx} px, ${paths.length} image(s) across ${subdirCount} subfolder(s) in ${moveToRoot})…`
      : editMode
        ? `Starting resize (max longest side ${maxPx} px, ${paths.length} image(s) across Control 1, Control 2 & Target)…`
        : `Starting resize (max longest side ${maxPx} px, ${paths.length} file(s))…`,
  );

  let resized = 0;
  let skipped = 0;
  let failed = 0;
  let madeWritable = 0;
  const failedPaths = [];
  const resizedPaths = [];
  const total = paths.length;
  const CONCURRENCY = 4;
  let cursor = 0;

  async function worker() {
    while (cursor < total) {
      const i = cursor++;
      const filePath = paths[i];
      try {
        const bytes = await readFile(filePath);
        const mime = mimeForPath(filePath);
        const result = await canvasResizeImage(bytes, mime, maxPx);
        if (result.skipped) {
          skipped++;
        } else {
          if (await invoke('make_file_writable', { path: filePath })) {
            madeWritable++;
          }
          await writeFile(filePath, result.data);
          resized++;
          resizedPaths.push(filePath);
        }
      } catch (e) {
        failed++;
        failedPaths.push(filePath);
        logLine(`Failed: ${fileNameFromPath(filePath)} — ${e.message || e}`);
      }
      const pct = Math.round(((resized + skipped + failed) / total) * 100);
      setTaskProgress(pct);
    }
  }

  try {
    const workers = [];
    for (let w = 0; w < Math.min(CONCURRENCY, total); w++) workers.push(worker());
    await Promise.all(workers);

    logLine('Resize finished.');
    logSummaryLine(`Summary — Resized: ${resized} file(s)`);
    logSummaryLine(`Summary — Skipped (already within limit): ${skipped} file(s)`);
    if (madeWritable > 0) {
      logSummaryLine(`Summary — Cleared read-only: ${madeWritable} file(s)`);
    }
    if (failed > 0) {
      logSummaryLine(`Summary — Failed: ${failed} file(s) (links open File Explorer)`);
      for (const fp of failedPaths) logSummaryExplorerLink(fp);
    }
    logSummaryLine(`Summary — Total images processed: ${total}`);

    if (resizedPaths.length > 0) {
      const items = [];
      if (editMode) {
        for (let i = 0; i < resizedPaths.length; i += 1) {
          items.push({ index: i, path: resizedPaths[i] });
        }
      } else {
        for (const rp of resizedPaths) {
          const rpNorm = normalizePathKey(rp);
          for (let i = 0; i < entries.length; i++) {
            if (normalizePathKey(entries[i].path) === rpNorm) {
              items.push({ index: i, path: entries[i].path });
              break;
            }
          }
        }
      }
      if (items.length > 0) {
        await invoke('rethumb', {
          scanId: currentScanId,
          items,
          highRes: highResThumbs,
        });
      }
    }
  } catch (e) {
    logTaskInvokeError('resize error', e);
  } finally {
    endTask();
  }
}

async function runCheck(root) {
  if (!requireFolder()) return;
  const scope = pathsForBatch();
  if (scope.kind === 'empty') {
    logLine('Select at least one image (select mode is on).');
    return;
  }
  const checkCorrupt = root.querySelector('#check-corrupt').checked;
  const checkDuplicates = root.querySelector('#check-duplicates').checked;
  if (!checkCorrupt && !checkDuplicates) {
    logLine('Turn on Integrity and/or Duplicates to run operation checks (live checks use the grid only).');
    return;
  }
  const basename = root.querySelector('#check-base')?.value ?? '';
  const paddingRaw = Number(root.querySelector('#check-padding')?.value);
  const padding = Number.isInteger(paddingRaw) && paddingRaw >= 0 && paddingRaw <= 12
    ? paddingRaw
    : 3;
  const pxRaw = parseInt(root.querySelector('#check-max-longest-side-px')?.value, 10);
  const maxLongestSidePx = Number.isInteger(pxRaw) && pxRaw >= 1 ? pxRaw : 1024;
  const mode = root.querySelector('#check-longest-side-mode')?.value;
  const longestSideExceedsThreshold = mode !== 'below';
  beginTask();
  if (scope.kind === 'paths') {
    logLine(`Running operation checks (${scope.paths.length} selected)…`);
  } else {
    logLine('Running operation checks…');
  }
  const unlistenCheckProgress = await listen('check-progress', (event) => {
    logLineFromPluginProgress(event.payload);
  });
  try {
    const checkPayload = {
      folder: currentFolder,
      basename,
      padding,
      checkFormats: false,
      checkSequence: false,
      checkMaxFileSize: false,
      maxFileSizeBytes: 0,
      checkMaxLongestSide: false,
      maxLongestSidePx,
      longestSideExceedsThreshold,
      checkCorrupt,
      checkDuplicates,
    };
    if (scope.kind === 'paths') {
      checkPayload.onlyPaths = scope.paths;
    }
    const result = await invoke('check_images', checkPayload);
    const lines = result.lines ?? result;
    const dupGroups = result.visualDuplicateGroups ?? result.visual_duplicate_groups;
    if (Array.isArray(lines)) {
      await logLinesYieldingCheck(lines, dupGroups);
    }
    logLine('Operation checks finished.');
    const ranCorrupt = result.ranCorruptCheck ?? result.ran_corrupt_check;
    const ranDup = result.ranDuplicatesCheck ?? result.ran_duplicates_check;
    const decodeOk = result.decodeOk ?? result.decode_ok;
    const duplicatesOk = result.duplicatesOk ?? result.duplicates_ok;
    if (ranCorrupt === true && typeof decodeOk === 'boolean') {
      logSummaryLine(`Summary — All images decode OK: ${decodeOk ? 'yes' : 'no'}`);
    }
    if (ranDup === true && typeof duplicatesOk === 'boolean') {
      logSummaryLine(`Summary — Visually similar duplicates: ${duplicatesOk ? 'no' : 'yes'}`);
      const dupDel =
        result.visualDuplicatePathsToDelete ?? result.visual_duplicate_paths_to_delete ?? [];
      if (!duplicatesOk && Array.isArray(dupDel) && dupDel.length > 0) {
        logSummaryDuplicateDeleteAction(dupDel);
      }
    }
  } catch (e) {
    logTaskInvokeError('check_images error', e);
  } finally {
    unlistenCheckProgress();
    endTask();
  }
}

let taskProgressUnlisten = null;

export async function initPanelBatch() {
  els = {
    out: document.getElementById('panel-task-out'),
    fill: document.getElementById('panel-task-progress-fill'),
    progressWrap: document.getElementById('panel-task-progress-wrap'),
    clearBtn: document.getElementById('panel-task-clear'),
  };

  if (taskProgressUnlisten) {
    taskProgressUnlisten();
    taskProgressUnlisten = null;
  }
  taskProgressUnlisten = await listen('task-progress', (event) => {
    const p = parseTaskProgressPercent(event.payload);
    if (p != null) setTaskProgress(p);
  });

  const root = document.getElementById('utilities-drawer') || document.getElementById('side-panel-inner');
  if (!root) return;

  syncEditDatasetUtilitiesUI(root);
  window.addEventListener('edit-dataset-state-changed', () => syncEditDatasetUtilitiesUI(root));

  syncConvertSourceFilter(root);
  root.querySelector('#convert-only-source-format')?.addEventListener('change', () => syncConvertSourceFilter(root));
  root.querySelector('#btn-panel-convert')?.addEventListener('click', () => {
    runConvert(root).catch((e) => logLine(`runConvert: ${e}`));
  });

  root.querySelector('#btn-panel-rename')?.addEventListener('click', () => {
    runRename(root).catch((e) => logLine(`runRename: ${e}`));
  });

  root.querySelector('#btn-panel-affix')?.addEventListener('click', () => {
    runAffix(root).catch((e) => logLine(`runAffix: ${e}`));
  });

  const RESIZE_MAX_PX_KEY = 'crz-imagekit-resize-max-px';
  const resizeMaxInput = root.querySelector('#resize-max-px');
  if (resizeMaxInput) {
    try {
      const savedPx = parseInt(localStorage.getItem(RESIZE_MAX_PX_KEY) || '', 10);
      if (Number.isInteger(savedPx) && savedPx >= 1 && savedPx <= 99999) {
        resizeMaxInput.value = String(savedPx);
      }
    } catch { /* ignore storage errors */ }
    const persistResizePx = () => {
      const val = parseInt(resizeMaxInput.value, 10);
      if (Number.isInteger(val) && val >= 1 && val <= 99999) {
        try { localStorage.setItem(RESIZE_MAX_PX_KEY, String(val)); } catch { /* ignore */ }
      }
    };
    resizeMaxInput.addEventListener('input', persistResizePx);
    resizeMaxInput.addEventListener('change', persistResizePx);
  }

  root.querySelector('#btn-panel-resize')?.addEventListener('click', () => {
    runResize(root).catch((e) => logLine(`runResize: ${e}`));
  });
  void syncResizeAllSubdirsToggle(root);
  window.addEventListener('move-root-changed', () => {
    void syncResizeAllSubdirsToggle(root);
  });

  root.querySelector('#btn-panel-split')?.addEventListener('click', () => {
    runSplit(root).catch((e) => logLine(`runSplit: ${e}`));
  });

  document.getElementById('btn-panel-cleanup')?.addEventListener('click', () => {
    runCleanup().catch((e) => logLine(`runCleanup: ${e}`));
  });

  const checkRoot = document.getElementById('check-popover') || root;
  const syncCheckHeaderDot = () => {
    const dot = document.getElementById('header-check-dot');
    if (!dot) return;
    const anyOn = Boolean(
      checkRoot.querySelector('#check-formats')?.checked
      || checkRoot.querySelector('#check-sequence')?.checked
      || checkRoot.querySelector('#check-max-longest-side')?.checked
    );
    dot.hidden = !anyOn;
  };
  syncCheckSequenceFields(checkRoot);
  syncCheckDimensionFields(checkRoot);
  syncCheckHeaderDot();
  const refreshGridCheck = () => {
    syncCheckHeaderDot();
    refreshCheckGridOverlay();
  };
  checkRoot.querySelector('#check-sequence')?.addEventListener('change', () => {
    syncCheckSequenceFields(checkRoot);
    refreshGridCheck();
  });
  checkRoot.querySelector('#check-base')?.addEventListener('input', refreshGridCheck);
  checkRoot.querySelector('#check-padding')?.addEventListener('input', refreshGridCheck);
  checkRoot.querySelector('#check-formats')?.addEventListener('change', refreshGridCheck);
  checkRoot.querySelector('#check-max-longest-side')?.addEventListener('change', () => {
    syncCheckDimensionFields(checkRoot);
    refreshGridCheck();
  });
  checkRoot.querySelector('#check-longest-side-mode')?.addEventListener('change', refreshGridCheck);
  checkRoot.querySelector('#check-max-longest-side-px')?.addEventListener('input', refreshGridCheck);
  checkRoot.querySelector('#btn-panel-check')?.addEventListener('click', () => {
    runCheck(checkRoot).catch((e) => logLine(`runCheck: ${e}`));
  });

  els.clearBtn?.addEventListener('click', () => {
    if (consoleTaskActive) {
      if (cancelAffixTask) {
        cancelAffixTask();
        return;
      }
      invoke('cancel_current_task').catch(() => {});
      return;
    }
    if (els.out) els.out.textContent = '';
    setUtilitiesLogNotice(false);
    logLine('Log cleared.');
  });
}
