import {
  sidePanelPage,
  setSidePanelPage,
  sidePanelInner,
  entries,
  getBookmarkedPaths,
  removeBookmark,
  clearBookmarks,
  isBookmarked,
  gridContainer,
  CELL_GAP,
} from './state.js';
import { initPanelBatch } from './panelBatch.js';
import { initPanelSelects } from './panelSelect.js';
import { initWatchdogPanel } from './watchdog.js';
import { initCaptionSearchPanel } from './captionSearch.js';
import { initWatermarkScan } from './watermarkScan.js';
import { columns, cellBlockHeight, visibleCells, refreshVisibleBookmarkStyles, onBookmarkChanged, scheduleRender } from './grid.js';

const PAGE_COUNT = 6;

function clampPage(i) {
  if (!Number.isFinite(i)) return 0;
  return Math.max(0, Math.min(PAGE_COUNT - 1, i));
}

const PANEL_NAV_ICONS = [
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="M3.29 7.12L12 12l8.71-4.88"/><path d="M12 22V12"/></svg>',
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="M22 4 12 14.01l-3-3"/></svg>',
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17c3-5 6-5 9 0s6 5 9 0"/><path d="M3 10c3-5 6-5 9 0s6 5 9 0"/></svg>',
];

const PANEL_PAGE_TITLES = ['Utilities', 'Check', 'Bookmarks', 'Image Watchdog', 'Captions', 'Watermarks'];

export function initSidePanelContent() {
  if (!sidePanelInner) return;

  let navHtml = '';
  for (let i = 0; i < PAGE_COUNT; i++) {
    const active = i === sidePanelPage;
    const activeClass = active ? ' active' : '';
    const sel = active ? 'true' : 'false';
    navHtml += '<button type="button" class="settings-nav-btn' + activeClass + '" data-panel-page="' + i + '" role="tab" aria-selected="' + sel + '" aria-label="' + PANEL_PAGE_TITLES[i] + '">'
      + '<span class="settings-nav-btn-icon" aria-hidden="true">' + PANEL_NAV_ICONS[i] + '</span>'
      + '</button>';
  }

  const p0 = sidePanelPage === 0 ? ' is-active' : '';
  const p1 = sidePanelPage === 1 ? ' is-active' : '';
  const p2 = sidePanelPage === 2 ? ' is-active' : '';
  const p3 = sidePanelPage === 3 ? ' is-active' : '';
  const p4 = sidePanelPage === 4 ? ' is-active' : '';
  const p5 = sidePanelPage === 5 ? ' is-active' : '';

  let pagesHtml = '';
  pagesHtml += `<div class="settings-page${p0}" data-panel-page="0" role="tabpanel" aria-label="Utilities">
    <div class="panel-utility-panel">
    <div class="panel-utility-card">
      <h3 class="panel-check-subheader">Convert</h3>
      <div class="panel-row">
        <label class="panel-field-label" for="convert-format-trigger">Output format</label>
        <div class="panel-select-wrap">
          <button type="button" class="panel-select-trigger" id="convert-format-trigger" aria-haspopup="listbox" aria-expanded="false">
            <span class="panel-select-value"></span>
          </button>
          <select id="convert-format" class="panel-select-native" autocomplete="off" tabindex="-1">
            <option value="png">PNG</option>
            <option value="jpg" selected>JPEG</option>
            <option value="webp">WebP</option>
            <option value="bmp">BMP</option>
            <option value="gif">GIF</option>
            <option value="tiff">TIFF</option>
          </select>
          <div class="panel-select-dropdown" role="listbox" hidden></div>
        </div>
      </div>
      <div class="panel-row convert-source-filter">
        <label class="panel-check panel-check--switch">
          <span class="panel-switch-wrap">
            <input type="checkbox" id="convert-only-source-format" class="panel-switch-input" autocomplete="off">
            <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
          </span>
          <span>Only convert: </span>
        </label>
        <div class="convert-source-filter-options" id="convert-source-format-wrap" aria-hidden="true">
          <div class="panel-select-wrap">
            <button type="button" class="panel-select-trigger" id="convert-source-format-trigger" aria-haspopup="listbox" aria-expanded="false" disabled>
              <span class="panel-select-value"></span>
            </button>
            <select id="convert-source-format" class="panel-select-native" autocomplete="off" tabindex="-1" disabled>
              <option value="png">PNG</option>
              <option value="jpg">JPEG</option>
              <option value="webp" selected>WebP</option>
              <option value="bmp">BMP</option>
              <option value="gif">GIF</option>
              <option value="tiff">TIFF</option>
            </select>
            <div class="panel-select-dropdown" role="listbox" hidden></div>
          </div>
        </div>
      </div>
      <button type="button" class="panel-btn-primary" id="btn-panel-convert">Convert</button>
    </div>
    <div class="panel-utility-card">
      <h3 class="panel-check-subheader">Rename</h3>
      <div class="panel-row">
        <label class="panel-field-label" for="rename-base">Basename</label>
        <input type="text" id="rename-base" class="panel-input" autocomplete="off" value="" placeholder="optional">
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="rename-start">Start</label>
        <input type="number" id="rename-start" class="panel-input panel-input-num" autocomplete="off" value="1" min="0" step="1">
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="rename-padding">Padding</label>
        <input type="number" id="rename-padding" class="panel-input panel-input-num" autocomplete="off" value="3" min="0" max="12" step="1">
        <span class="panel-field-hint">padding 3 = 001, padding 4 = 0001, etc</span>
      </div>
      <button type="button" class="panel-btn-primary" id="btn-panel-rename">Rename</button>
    </div>
    <div class="panel-utility-card">
      <h3 class="panel-check-subheader">Prefix / Suffix</h3>
      <div class="panel-row" id="affix-scope-row" hidden>
        <label class="panel-field-label" for="affix-scope-trigger">Apply to</label>
        <div class="panel-select-wrap">
          <button type="button" class="panel-select-trigger" id="affix-scope-trigger" aria-haspopup="listbox" aria-expanded="false">
            <span class="panel-select-value"></span>
          </button>
          <select id="affix-scope" class="panel-select-native" autocomplete="off" tabindex="-1">
            <option value="all" selected>All images</option>
            <option value="control1">Only Control 1</option>
            <option value="control2">Only Control 2</option>
            <option value="target">Only Target</option>
          </select>
          <div class="panel-select-dropdown" role="listbox" hidden></div>
        </div>
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="affix-operation-trigger">Operation</label>
        <div class="panel-select-wrap">
          <button type="button" class="panel-select-trigger" id="affix-operation-trigger" aria-haspopup="listbox" aria-expanded="false">
            <span class="panel-select-value"></span>
          </button>
          <select id="affix-operation" class="panel-select-native" autocomplete="off" tabindex="-1">
            <option value="add" selected>Add</option>
            <option value="remove">Remove</option>
          </select>
          <div class="panel-select-dropdown" role="listbox" hidden></div>
        </div>
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="affix-prefix">Prefix</label>
        <input type="text" id="affix-prefix" class="panel-input" autocomplete="off" placeholder="e.g. photo_">
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="affix-suffix">Suffix</label>
        <input type="text" id="affix-suffix" class="panel-input" autocomplete="off" placeholder="e.g. _edited">
        <span class="panel-field-hint">Add or remove text before / after the name, keeping the extension. Removal skips names without the specified text. All images, or selected images in selection mode.</span>
      </div>
      <button type="button" class="panel-btn-primary" id="btn-panel-affix">Apply prefix / suffix</button>
    </div>
    <div class="panel-utility-card">
      <h3 class="panel-check-subheader">Resize</h3>
      <div class="panel-row">
        <label class="panel-field-label" for="resize-max-px">Max longest side (px)</label>
        <input type="number" id="resize-max-px" class="panel-input panel-input-num" autocomplete="off" value="1280" min="1" max="99999" step="1">
      </div>
      <button type="button" class="panel-btn-primary" id="btn-panel-resize">Resize</button>
    </div>
    <div class="panel-utility-card" id="panel-card-split">
      <h3 class="panel-check-subheader">Split</h3>
      <div class="panel-row">
        <label class="panel-field-label" for="split-suffix">Suffix</label>
        <input type="text" id="split-suffix" class="panel-input" autocomplete="off" value="" placeholder="e.g. _alt">
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="split-target-folder">Subfolder name</label>
        <input type="text" id="split-target-folder" class="panel-input" autocomplete="off" value="" placeholder="folder in this directory">
      </div>
      <button type="button" class="panel-btn-primary" id="btn-panel-split">Split</button>
    </div>
    <div class="panel-utility-card">
      <h3 class="panel-check-subheader">Clean Up</h3>
      <div class="panel-row">
        <span class="panel-field-hint">Delete caption .txt files that have no image with the same name in this folder (leftover pairs from deleted images).</span>
      </div>
      <button type="button" class="panel-btn-primary" id="btn-panel-cleanup">Clean up folder</button>
    </div>
    </div>
  </div>`;

  pagesHtml += `<div class="settings-page${p1}" data-panel-page="1" role="tabpanel" aria-label="Check">
    <div class="panel-check-stack">
    <div class="panel-check-page-card">
      <div class="panel-check-section">
        <h3 class="panel-check-subheader">Live Checks</h3>
        <div class="panel-check-card">
          <label class="panel-check panel-check--switch">
            <span class="panel-switch-wrap">
              <input type="checkbox" id="check-formats" class="panel-switch-input" autocomplete="off">
              <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
            </span>
            <span class="panel-check-title">Extension</span>
          </label>
          <div class="panel-check-content">
            <p class="panel-check-desc">Check images are the same file type</p>
          </div>
        </div>
        <div class="panel-check-card">
          <label class="panel-check panel-check--switch">
            <span class="panel-switch-wrap">
              <input type="checkbox" id="check-sequence" class="panel-switch-input" autocomplete="off">
              <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
            </span>
            <span class="panel-check-title">Names</span>
          </label>
          <div class="panel-check-content">
            <p class="panel-check-desc">Check names are sequential</p>
            <div class="panel-nested check-sequence-fields" id="check-sequence-fields" hidden>
              <div class="panel-row">
                <label class="panel-field-label" for="check-base">Basename</label>
                <input type="text" id="check-base" class="panel-input" autocomplete="off" value="" placeholder="optional">
              </div>
              <div class="panel-row">
                <label class="panel-field-label" for="check-padding">Padding</label>
                <input type="number" id="check-padding" class="panel-input panel-input-num" autocomplete="off" value="3" min="0" max="12" step="1">
              </div>
            </div>
          </div>
        </div>
        <div class="panel-check-card">
          <label class="panel-check panel-check--switch">
            <span class="panel-switch-wrap">
              <input type="checkbox" id="check-max-longest-side" class="panel-switch-input" autocomplete="off">
              <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
            </span>
            <span class="panel-check-title">Dimensions</span>
          </label>
          <div class="panel-check-content">
            <p class="panel-check-desc">Check image dimensions longest side</p>
            <div class="panel-nested check-dimension-fields" id="check-dimension-fields" hidden>
              <div class="panel-row">
                <label class="panel-field-label" for="check-longest-side-mode-trigger">Compare</label>
                <div class="panel-select-wrap">
                  <button type="button" class="panel-select-trigger" id="check-longest-side-mode-trigger" aria-haspopup="listbox" aria-expanded="false">
                    <span class="panel-select-value"></span>
                  </button>
                  <select id="check-longest-side-mode" class="panel-select-native" autocomplete="off" tabindex="-1">
                    <option value="exceeds" selected>Larger than limit</option>
                    <option value="below">Smaller than limit</option>
                  </select>
                  <div class="panel-select-dropdown" role="listbox" hidden></div>
                </div>
              </div>
              <div class="panel-row">
                <label class="panel-field-label" for="check-max-longest-side-px">Limit (px)</label>
                <input type="number" id="check-max-longest-side-px" class="panel-input panel-input-num" autocomplete="off" value="1024" min="1" max="999999" step="1">
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="panel-check-page-card panel-check-page-card--operation">
      <div class="panel-check-section">
        <h3 class="panel-check-subheader">Operation Checks</h3>
        <div class="panel-check-card">
          <label class="panel-check panel-check--switch">
            <span class="panel-switch-wrap">
              <input type="checkbox" id="check-corrupt" class="panel-switch-input" autocomplete="off">
              <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
            </span>
            <span class="panel-check-title">Integrity</span>
          </label>
          <div class="panel-check-content">
            <p class="panel-check-desc">Check for corrupted images</p>
          </div>
        </div>
        <div class="panel-check-card">
          <label class="panel-check panel-check--switch">
            <span class="panel-switch-wrap">
              <input type="checkbox" id="check-duplicates" class="panel-switch-input" autocomplete="off">
              <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
            </span>
            <span class="panel-check-title">Duplicates</span>
          </label>
          <div class="panel-check-content">
            <p class="panel-check-desc">Check for image duplicates</p>
          </div>
        </div>
      </div>
      <button type="button" class="panel-btn-primary" id="btn-panel-check">Run operation checks</button>
    </div>
    </div>
  </div>`;

  pagesHtml += `<div class="settings-page${p2}" data-panel-page="2" role="tabpanel" aria-label="Bookmarks">
    <div class="panel-utility-panel">
    <div class="panel-utility-card">
      <div class="panel-bookmark-header">
        <h3 class="panel-check-subheader">Bookmarks</h3>
        <button type="button" class="panel-bookmark-clear" id="btn-clear-bookmarks">Clear All</button>
      </div>
      <div class="panel-bookmark-list" id="panel-bookmark-list"></div>
      <p class="panel-bookmark-empty" id="panel-bookmark-empty">No bookmarks yet. Click the bookmark icon on images to bookmark them.</p>
    </div>
    </div>
  </div>`;

  pagesHtml += `<div class="settings-page${p3}" data-panel-page="3" role="tabpanel" aria-label="Image Watchdog">
    <div class="panel-utility-panel wd-panel">
    <div class="panel-utility-card wd-card">
      <div class="wd-controls">
        <button type="button" class="wd-btn wd-btn-primary" id="wd-btn-start">Start</button>
        <button type="button" class="wd-btn" id="wd-btn-pause" disabled>Pause</button>
        <button type="button" class="wd-btn wd-btn-stop" id="wd-btn-stop" disabled>Stop</button>
        <span class="wd-status" id="wd-status">Stopped</span>
      </div>
      <p class="panel-field-hint wd-hint" id="wd-hint">New PNG/GIF/WebP/BMP/TIFF/ICO files dropped into a watched folder are converted to PNG and given a random 10-character name; JPEGs are renamed only. Image counts keep updating even while conversion is paused.</p>
    </div>
    <div class="panel-utility-card wd-card">
      <div class="wd-section-head">
        <h3 class="panel-check-subheader">Watched Folders</h3>
        <button type="button" class="wd-btn wd-btn-small" id="wd-btn-add-folder">Add…</button>
      </div>
      <ul class="wd-folder-list" id="wd-folder-list"></ul>
      <p class="panel-field-hint wd-empty" id="wd-folder-empty">No folders yet. Click “Add…” to watch a folder.</p>
    </div>
    <div class="panel-utility-card wd-card">
      <h3 class="panel-check-subheader">Image Counts</h3>
      <div class="wd-counts-table" role="table" aria-label="Image counts by folder">
        <div class="wd-counts-row wd-counts-header" role="row">
          <span role="columnheader">Dir name</span>
          <span role="columnheader">Images</span>
        </div>
        <div class="wd-counts-body" id="wd-counts-body"></div>
      </div>
    </div>
    <div class="panel-utility-card wd-card wd-card-log">
      <h3 class="panel-check-subheader">Log</h3>
      <div class="wd-log" id="wd-log"></div>
    </div>
    </div>
  </div>`;

  pagesHtml += `<div class="settings-page settings-page--fill${p4}" data-panel-page="4" role="tabpanel" aria-label="Captions">
    <div class="panel-utility-panel cfind-panel">
    <div class="panel-utility-card">
      <h3 class="panel-check-subheader">Insert Word</h3>
      <div class="panel-row">
        <label class="panel-field-label" for="ctrigger-word">Word</label>
        <input type="text" id="ctrigger-word" class="panel-input" autocomplete="off" placeholder="word or phrase">
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="ctrigger-position">Position</label>
        <select id="ctrigger-position" class="panel-input">
          <option value="prepend">Prepend (start)</option>
          <option value="append">Append (end)</option>
        </select>
      </div>
      <p class="panel-field-hint">Applies to selected images, or all images if none are selected. Uses a comma separator; skips blank captions and words already at the chosen end.</p>
      <button type="button" class="panel-btn-primary" id="ctrigger-apply">Insert Word</button>
      <p class="panel-field-hint cfind-status" id="ctrigger-status" role="status" aria-live="polite"></p>
    </div>
    <div class="panel-utility-card">
      <h3 class="panel-check-subheader">Find &amp; Replace in Captions</h3>
      <div class="panel-row">
        <label class="panel-field-label" for="cfind-find">Find</label>
        <input type="text" id="cfind-find" class="panel-input" autocomplete="off" placeholder="word or phrase">
      </div>
      <div class="panel-row">
        <label class="panel-field-label" for="cfind-replace">Replace</label>
        <input type="text" id="cfind-replace" class="panel-input" autocomplete="off" placeholder="replacement">
      </div>
      <div class="cfind-options">
        <label class="panel-check panel-check--switch">
          <span class="panel-switch-wrap">
            <input type="checkbox" id="cfind-case" class="panel-switch-input" autocomplete="off">
            <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
          </span>
          <span>Case sensitive</span>
        </label>
        <label class="panel-check panel-check--switch">
          <span class="panel-switch-wrap">
            <input type="checkbox" id="cfind-word" class="panel-switch-input" autocomplete="off">
            <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
          </span>
          <span>Whole word</span>
        </label>
      </div>
      <button type="button" class="panel-btn-primary" id="cfind-replace-all">Replace All</button>
      <p class="panel-field-hint cfind-status" id="cfind-status"></p>
    </div>
    <div class="panel-utility-card cfind-results-card">
      <h3 class="panel-check-subheader" id="cfind-results-header">Matches</h3>
      <div class="cfind-results" id="cfind-results"></div>
    </div>
    </div>
  </div>`;

  pagesHtml += `<div class="settings-page${p5}" data-panel-page="5" role="tabpanel" aria-label="Watermarks">
    <div class="panel-utility-panel">
      <div class="panel-utility-card watermark-card">
        <h3 class="panel-check-subheader">Watermark Detection</h3>
        <p class="panel-field-hint">Scan selected images, or the whole gallery, and flag detected watermarks for review. Runs locally with the bundled model.</p>
        <div class="panel-row">
          <label class="panel-field-label" for="watermark-threshold">Confidence</label>
          <input id="watermark-threshold" class="panel-input panel-input-num" type="number" min="0.01" max="1" step="0.05" value="0.5" autocomplete="off">
        </div>
        <div class="watermark-actions">
          <button type="button" id="watermark-scan-btn" class="panel-btn-primary">Scan Watermarks</button>
          <button type="button" id="watermark-cancel-btn" class="panel-btn-primary" hidden>Cancel</button>
          <button type="button" id="watermark-clear-flags-btn" class="panel-btn-primary">Clear All Flags</button>
        </div>
        <p id="watermark-status" class="panel-field-hint watermark-status" role="status" aria-live="polite"></p>
      </div>
      <div class="panel-utility-card watermark-card">
        <h3 class="panel-check-subheader">Scan Log</h3>
        <pre id="watermark-log" class="watermark-log"></pre>
      </div>
    </div>
  </div>`;

  sidePanelInner.innerHTML = '<div class="settings-shell"><nav class="settings-nav" aria-label="Panel sections" role="tablist">' + navHtml + '</nav><div class="settings-column"><div class="settings-pages">' + pagesHtml + '</div></div></div>';
  initWatermarkScan();

  const navBtns = sidePanelInner.querySelectorAll('.settings-nav-btn');
  const pageEls = sidePanelInner.querySelectorAll('.settings-page');

  function goToPage(i) {
    const next = clampPage(i);
    if (next !== sidePanelPage) setSidePanelPage(next);
    navBtns.forEach((b, j) => {
      b.classList.toggle('active', j === next);
      b.setAttribute('aria-selected', j === next ? 'true' : 'false');
    });
    pageEls.forEach((p, j) => p.classList.toggle('is-active', j === next));
  }

  navBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const raw = parseInt(btn.dataset.panelPage, 10);
      goToPage(raw);
    });
  });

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

  function fileNameFromPath(p) {
    const s = String(p).replace(/[/\\]+$/, '');
    const m = s.match(/[^/\\]+$/);
    return m ? m[0] : s;
  }

  function renderBookmarkList() {
    const listEl = document.getElementById('panel-bookmark-list');
    const emptyEl = document.getElementById('panel-bookmark-empty');
    if (!listEl || !emptyEl) return;
    const paths = getBookmarkedPaths();
    listEl.replaceChildren();
    if (paths.length === 0) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    for (const path of paths) {
      const idx = entries.findIndex((e) => e.path === path);
      if (idx < 0) continue;
      const row = document.createElement('div');
      row.className = 'panel-bookmark-row';
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'panel-bookmark-name';
      name.textContent = fileNameFromPath(path);
      name.addEventListener('click', () => {
        scrollGridToIndex(idx);
        requestAnimationFrame(() => {
          scheduleRender();
          requestAnimationFrame(() => {
            const cell = visibleCells.get(idx);
            if (!cell) return;
            cell.classList.remove('thumb-cell--viewer-flash');
            void cell.offsetWidth;
            cell.classList.add('thumb-cell--viewer-flash');
            cell.addEventListener('animationend', () => {
              cell.classList.remove('thumb-cell--viewer-flash');
            }, { once: true });
          });
        });
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'panel-bookmark-remove';
      remove.setAttribute('aria-label', 'Remove bookmark');
      remove.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';
      remove.addEventListener('click', () => {
        removeBookmark(path);
        refreshVisibleBookmarkStyles();
        renderBookmarkList();
      });
      row.appendChild(name);
      row.appendChild(remove);
      listEl.appendChild(row);
    }
  }

  document.getElementById('btn-clear-bookmarks')?.addEventListener('click', () => {
    clearBookmarks();
    refreshVisibleBookmarkStyles();
    renderBookmarkList();
  });

  renderBookmarkList();
  onBookmarkChanged(renderBookmarkList);
  refreshBookmarkList = renderBookmarkList;

  void initPanelBatch();
  initPanelSelects(sidePanelInner);
  void initWatchdogPanel();
  initCaptionSearchPanel();
}

let refreshBookmarkList = null;
export function refreshBookmarkPanel() {
  refreshBookmarkList?.();
}
