import { invoke } from '@tauri-apps/api/core';
import {
  entries, gridContainer, CELL_GAP, selectedIndices, currentFolder, currentScanId,
  applySavedCaptionBatch, finishSavedCaptionBatches,
  getCaptionForPath, setCaptionForPath, onCaptionChanged,
} from './state.js';
import { columns, cellBlockHeight, visibleCells, scheduleRender, syncVisibleCaptionInputsFromState } from './grid.js';
import { insertionPaths, insertInBatches } from './insertWord.js';
import { setCaptionHighlight } from './captionHighlight.js';

// Find & Replace across all loaded captions. Captions live in state
// (getCaptionForPath), sourced from the sidecar .txt files; writes go back to
// both state and the sidecars via save_caption_sidecars.

let els = null;
let searchDebounce = null;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function currentOptions() {
  return {
    caseSensitive: !!els?.caseToggle?.checked,
    wholeWord: !!els?.wordToggle?.checked,
  };
}

/** Fresh (stateful) global regex for the term, or null if the term is empty. */
function buildMatcher(term, { caseSensitive, wholeWord }) {
  if (!term) return null;
  let pattern = escapeRegExp(term);
  if (wholeWord) pattern = `\\b${pattern}\\b`;
  try {
    return new RegExp(pattern, caseSensitive ? 'g' : 'gi');
  } catch {
    return null;
  }
}

function countMatches(text, term, opts) {
  const m = buildMatcher(term, opts);
  if (!m) return 0;
  const found = text.match(m);
  return found ? found.length : 0;
}

function setStatus(text) {
  if (els?.status) els.status.textContent = text || '';
}

function setTriggerStatus(text) {
  if (els?.triggerStatus) els.triggerStatus.textContent = text || '';
}

// ── Jump to a grid item (scroll + flash), mirroring the bookmarks list ──

function scrollGridToIndex(index) {
  if (index < 0 || !gridContainer) return;
  const row = Math.floor(index / columns);
  const stride = cellBlockHeight() + CELL_GAP;
  const cellTop = CELL_GAP + row * stride;
  const cellBot = cellTop + cellBlockHeight();
  const viewTop = gridContainer.scrollTop;
  const viewBot = viewTop + gridContainer.clientHeight;
  if (cellTop < viewTop) {
    gridContainer.scrollTop = cellTop - CELL_GAP;
  } else if (cellBot > viewBot) {
    gridContainer.scrollTop = cellBot - gridContainer.clientHeight + CELL_GAP;
  }
}

function jumpToIndex(index) {
  scrollGridToIndex(index);
  requestAnimationFrame(() => {
    scheduleRender();
    requestAnimationFrame(() => {
      const cell = visibleCells.get(index);
      if (!cell) return;
      cell.classList.remove('thumb-cell--viewer-flash');
      void cell.offsetWidth;
      cell.classList.add('thumb-cell--viewer-flash');
      cell.addEventListener('animationend', () => {
        cell.classList.remove('thumb-cell--viewer-flash');
      }, { once: true });
    });
  });
}

// ── Snippet rendering ──

function appendHighlighted(parent, str, term, opts) {
  const matcher = buildMatcher(term, opts);
  if (!matcher) {
    parent.appendChild(document.createTextNode(str));
    return;
  }
  let last = 0;
  let m;
  while ((m = matcher.exec(str)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(str.slice(last, m.index)));
    const mark = document.createElement('mark');
    mark.className = 'cfind-hl';
    mark.textContent = m[0];
    parent.appendChild(mark);
    last = m.index + m[0].length;
    if (m[0].length === 0) matcher.lastIndex += 1; // guard against zero-width loops
  }
  if (last < str.length) parent.appendChild(document.createTextNode(str.slice(last)));
}

function buildSnippet(target, caption, term, opts) {
  const matcher = buildMatcher(term, opts);
  const first = matcher ? matcher.exec(caption) : null;
  const CTX = 48;
  if (!first) {
    target.appendChild(document.createTextNode(caption.slice(0, 120)));
    return;
  }
  const start = Math.max(0, first.index - CTX);
  const end = Math.min(caption.length, first.index + first[0].length + CTX);
  if (start > 0) target.appendChild(document.createTextNode('…'));
  appendHighlighted(target, caption.slice(start, end), term, opts);
  if (end < caption.length) target.appendChild(document.createTextNode('…'));
}

// ── Search + render ──

function collectMatches() {
  const term = els.findInput.value;
  const opts = currentOptions();
  const out = [];
  if (!term) return out;
  for (let i = 0; i < entries.length; i += 1) {
    const path = entries[i].path;
    const caption = getCaptionForPath(path);
    if (!caption) continue;
    const count = countMatches(caption, term, opts);
    if (count > 0) {
      out.push({ index: i, path, filename: entries[i].filename, caption, count });
    }
  }
  return out;
}

function renderResults() {
  if (!els) return;
  const term = els.findInput.value;
  const headerDot = document.getElementById('header-captions-dot');
  if (headerDot) headerDot.hidden = !term;
  // Mirror the term into the grid so caption boxes highlight it too.
  setCaptionHighlight(term, currentOptions());
  const results = collectMatches();
  els.results.replaceChildren();

  if (!term) {
    els.header.textContent = 'Matches';
    setStatus('');
    const hint = document.createElement('p');
    hint.className = 'panel-field-hint';
    hint.textContent = entries.length
      ? 'Type a word or phrase to find it across all captions.'
      : 'Open a folder with captions first.';
    els.results.appendChild(hint);
    return;
  }

  const totalMatches = results.reduce((sum, r) => sum + r.count, 0);
  els.header.textContent = `Matches — ${totalMatches} in ${results.length} caption${results.length === 1 ? '' : 's'}`;

  if (results.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'panel-field-hint';
    empty.textContent = 'No captions contain that text.';
    els.results.appendChild(empty);
    return;
  }

  if (results.length > 200) {
    const hint = document.createElement('p');
    hint.className = 'panel-field-hint';
    hint.textContent = 'Showing the first 200 matching captions. Refine your search to narrow the results.';
    els.results.appendChild(hint);
  }
  const opts = currentOptions();
  for (const r of results.slice(0, 200)) {
    const row = document.createElement('div');
    row.className = 'cfind-result-row';

    const head = document.createElement('div');
    head.className = 'cfind-result-head';

    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'cfind-jump';
    jump.title = 'Jump to this image in the grid';
    jump.textContent = r.filename;
    jump.addEventListener('click', () => jumpToIndex(r.index));

    const count = document.createElement('span');
    count.className = 'cfind-count';
    count.textContent = r.count > 1 ? `${r.count}×` : '';

    head.append(jump, count);

    const snippet = document.createElement('div');
    snippet.className = 'cfind-snippet';
    buildSnippet(snippet, r.caption, term, opts);

    const replaceBtn = document.createElement('button');
    replaceBtn.type = 'button';
    replaceBtn.className = 'cfind-row-replace';
    replaceBtn.textContent = 'Replace';
    replaceBtn.title = 'Replace in this caption';
    replaceBtn.addEventListener('click', () => replaceInOne(r.path));

    row.append(head, snippet, replaceBtn);
    els.results.appendChild(row);
  }
}

function scheduleSearch() {
  if (searchDebounce) clearTimeout(searchDebounce);
  searchDebounce = setTimeout(renderResults, 200);
}

// ── Replace ──

function replaceInOne(path) {
  const term = els.findInput.value;
  if (!term) return;
  const opts = currentOptions();
  const matcher = buildMatcher(term, opts);
  if (!matcher) return;
  const cur = getCaptionForPath(path) || '';
  const next = cur.replace(matcher, els.replaceInput.value);
  if (next === cur) return;
  setCaptionForPath(path, next);
  invoke('save_caption_sidecars', { captions: { [path]: next } }).catch(() => {});
  syncVisibleCaptionInputsFromState();
  renderResults();
  setStatus(`Replaced in ${filenameFor(path)}.`);
}

function filenameFor(path) {
  const e = entries.find((x) => x.path === path);
  return e ? e.filename : path;
}

function replaceAll() {
  const term = els.findInput.value;
  if (!term) {
    setStatus('Enter text to find first.');
    return;
  }
  const opts = currentOptions();
  const replacement = els.replaceInput.value;

  // Dry run to count, then confirm before writing sidecars.
  const targets = [];
  let totalOccurrences = 0;
  for (const e of entries) {
    const cur = getCaptionForPath(e.path);
    if (!cur) continue;
    const count = countMatches(cur, term, opts);
    if (count === 0) continue;
    const next = cur.replace(buildMatcher(term, opts), replacement);
    if (next !== cur) {
      targets.push({ path: e.path, next });
      totalOccurrences += count;
    }
  }

  if (targets.length === 0) {
    setStatus('Nothing to replace.');
    return;
  }

  const ok = window.confirm(
    `Replace ${totalOccurrences} occurrence(s) of "${term}" across ${targets.length} caption(s)?\n\nThis rewrites the caption .txt sidecars and cannot be undone.`
  );
  if (!ok) return;

  const captions = {};
  for (const t of targets) {
    setCaptionForPath(t.path, t.next);
    captions[t.path] = t.next;
  }
  invoke('save_caption_sidecars', { captions }).catch(() => {});
  syncVisibleCaptionInputsFromState();
  renderResults();
  setStatus(`Replaced ${totalOccurrences} occurrence(s) in ${targets.length} caption(s).`);
}

let inserting = false;

async function insertWord() {
  if (inserting) return;
  const word = String(els?.triggerInput?.value ?? '').trim();
  if (!word) {
    setTriggerStatus('Enter a word or phrase first.');
    return;
  }
  const folder = currentFolder;
  const scanId = currentScanId;
  const paths = insertionPaths(entries, selectedIndices);
  if (!folder || !paths.length) {
    setTriggerStatus('No images to update.');
    return;
  }
  const append = els.triggerPosition.value === 'append';
  const scope = selectedIndices.size ? `${paths.length} selected image(s)` : `all ${paths.length} images in this folder`;
  if (!window.confirm(`${append ? 'Append' : 'Prepend'} "${word}" to captions for ${scope}?\n\nThis rewrites caption .txt files. Blank captions and existing words at that end are skipped.`)) return;

  inserting = true;
  clearTimeout(searchDebounce);
  els.triggerApplyBtn.disabled = true;
  els.triggerInput.disabled = true;
  els.triggerPosition.disabled = true;
  let lastProgress = { updated: 0 };
  const isCurrent = () => currentFolder === folder && currentScanId === scanId;
  setTriggerStatus(`Updating captions for ${scope}...`);
  try {
    const result = await insertInBatches({
      paths,
      isCurrent,
      write: (batch) => invoke('insert_caption_word_batch', { paths: batch, word, append }),
      apply: (captions) => {
        applySavedCaptionBatch(folder, captions);
        if (isCurrent()) syncVisibleCaptionInputsFromState();
      },
      progress: (totals) => {
        lastProgress = { ...totals };
        setTriggerStatus(`Processed ${totals.processed} / ${paths.length}; updated ${totals.updated} caption(s)...`);
      },
    });
    setTriggerStatus(`${result.stopped ? 'Stopped after folder changed. ' : ''}Updated ${result.updated} caption(s). Skipped ${result.skipped} blank/already-present caption(s).${result.failed ? ` Failed: ${result.failed}. ${result.firstError}` : ''}`);
  } catch (error) {
    setTriggerStatus(`Insertion stopped after ${lastProgress.updated} confirmed update(s): ${error}. Some files in the last batch may have been saved; retrying skips words already inserted.`);
  } finally {
    finishSavedCaptionBatches();
    inserting = false;
    els.triggerApplyBtn.disabled = false;
    els.triggerInput.disabled = false;
    els.triggerPosition.disabled = false;
    renderResults();
  }
}

export function initCaptionSearchPanel() {
  els = {
    triggerInput: document.getElementById('ctrigger-word'),
    triggerApplyBtn: document.getElementById('ctrigger-apply'),
    triggerStatus: document.getElementById('ctrigger-status'),
    triggerPosition: document.getElementById('ctrigger-position'),
    findInput: document.getElementById('cfind-find'),
    replaceInput: document.getElementById('cfind-replace'),
    caseToggle: document.getElementById('cfind-case'),
    wordToggle: document.getElementById('cfind-word'),
    replaceAllBtn: document.getElementById('cfind-replace-all'),
    status: document.getElementById('cfind-status'),
    header: document.getElementById('cfind-results-header'),
    results: document.getElementById('cfind-results'),
  };
  if (!els.findInput) return;

  els.findInput.addEventListener('input', scheduleSearch);
  els.caseToggle?.addEventListener('change', renderResults);
  els.wordToggle?.addEventListener('change', renderResults);
  els.replaceAllBtn?.addEventListener('click', replaceAll);
  els.triggerApplyBtn?.addEventListener('click', insertWord);
  els.triggerInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      insertWord();
    }
  });
  els.findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      renderResults();
    }
  });

  // Captions edited anywhere (grid, viewer, autocaption, replace) — refresh the
  // matches so they never go stale. Only bother when a search is active.
  onCaptionChanged(() => {
    if (!inserting && els?.findInput.value) scheduleSearch();
  });

  renderResults();
}
