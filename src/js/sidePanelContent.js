import { convertFileSrc } from '@tauri-apps/api/core';
import {
  entries,
  thumbPaths,
  thumbPathsByPath,
  getBookmarkedPaths,
  removeBookmark,
  clearBookmarks,
  gridContainer,
  CELL_GAP,
} from './state.js';
import { initPanelBatch } from './panelBatch.js';
import { initPanelSelects } from './panelSelect.js';
import { initWatchdogPanel } from './watchdog.js';
import { initCaptionSearchPanel } from './captionSearch.js';
import { initWatermarkScan } from './watermarkScan.js';
import { initDatasetHealth } from './datasetHealth.js';
import { initPopover } from './popover.js';
import { columns, cellBlockHeight, visibleCells, refreshVisibleBookmarkStyles, onBookmarkChanged, scheduleRender } from './grid.js';

export function initSidePanelContent() {
  // Mount Utilities + Task Log panes inside the bottom floating capsule's Utilities drawer.
  const utilitiesDrawer = document.getElementById('utilities-drawer');
  if (utilitiesDrawer) {
    utilitiesDrawer.innerHTML = `
      <div class="util-pane is-active" data-util-pane="convert" role="tabpanel" aria-label="Convert">
        <div class="util-pane-head">
          <h3 class="panel-check-subheader">Convert</h3>
        </div>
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

      <div class="util-pane" data-util-pane="rename" role="tabpanel" aria-label="Rename">
        <div class="util-pane-head">
          <h3 class="panel-check-subheader">Rename</h3>
        </div>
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

      <div class="util-pane" data-util-pane="affix" role="tabpanel" aria-label="Prefix / Suffix">
        <div class="util-pane-head">
          <h3 class="panel-check-subheader">Prefix / Suffix</h3>
        </div>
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
          <span class="panel-field-hint">Add or remove text before / after the name, keeping the extension. All images, or selected images in selection mode.</span>
        </div>
        <button type="button" class="panel-btn-primary" id="btn-panel-affix">Apply prefix / suffix</button>
      </div>

      <div class="util-pane" data-util-pane="resize" role="tabpanel" aria-label="Resize">
        <div class="util-pane-head">
          <h3 class="panel-check-subheader">Resize</h3>
        </div>
        <div class="panel-row">
          <label class="panel-field-label" for="resize-max-px">Max longest side (px)</label>
          <input type="number" id="resize-max-px" class="panel-input panel-input-num" autocomplete="off" value="1280" min="1" max="99999" step="1">
        </div>
        <button type="button" class="panel-btn-primary" id="btn-panel-resize">Resize</button>
        <div class="resize-all-subdirs-row" id="resize-all-subdirs-row" hidden>
          <label class="panel-check panel-check--switch">
            <span class="panel-switch-wrap">
              <input type="checkbox" id="resize-all-subdirs" class="panel-switch-input" autocomplete="off">
              <span class="panel-switch" aria-hidden="true"><span class="panel-switch-knob"></span></span>
            </span>
            <span id="resize-all-subdirs-label">All subfolders</span>
          </label>
        </div>
      </div>

      <div class="util-pane" data-util-pane="split" id="panel-card-split" role="tabpanel" aria-label="Split">
        <div class="util-pane-head">
          <h3 class="panel-check-subheader">Split</h3>
        </div>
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

      <div class="util-pane util-log-pane" data-util-pane="log" role="tabpanel" aria-label="Task Log">
        <div class="util-pane-head">
          <span id="task-log-panel-title" class="panel-check-subheader">Task Log</span>
          <button type="button" class="panel-task-clear" id="panel-task-clear" aria-label="Clear log">Clear</button>
        </div>
        <div class="panel-task-progress-wrap" id="panel-task-progress-wrap" hidden aria-hidden="true">
          <div class="panel-task-progress"><div class="panel-task-progress-fill" id="panel-task-progress-fill"></div></div>
        </div>
        <div class="panel-task-log" id="panel-task-out" role="log" aria-live="polite"></div>
      </div>
    `;
  }

  // Mount quick-tool panels inside their top-bar hover popovers.
  const checkPopover = document.getElementById('check-popover');
  if (checkPopover) {
    checkPopover.innerHTML = `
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
        <div class="panel-check-page-card panel-check-page-card--operation">
          <div class="panel-check-section">
            <h3 class="panel-check-subheader">Clean Up</h3>
            <p class="panel-field-hint">Delete caption .txt files that have no image with the same name in this folder (leftover pairs from deleted images).</p>
          </div>
          <button type="button" class="panel-btn-primary" id="btn-panel-cleanup">Clean up folder</button>
        </div>
      </div>
    `;
  }

  const bookmarksPopover = document.getElementById('bookmarks-popover');
  if (bookmarksPopover) {
    bookmarksPopover.innerHTML = `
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
    `;
  }

  const watchdogPopover = document.getElementById('watchdog-popover');
  if (watchdogPopover) {
    watchdogPopover.innerHTML = `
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
    `;
  }

  const captionsPopover = document.getElementById('captions-popover');
  if (captionsPopover) {
    captionsPopover.innerHTML = `
      <div class="panel-utility-panel cfind-panel">
        <div class="panel-utility-card">
          <h3 class="panel-check-subheader">Insert Word</h3>
          <div class="panel-row">
            <label class="panel-field-label" for="ctrigger-word">Word</label>
            <input type="text" id="ctrigger-word" class="panel-input" autocomplete="off" placeholder="word or phrase">
          </div>
          <div class="panel-row">
            <label class="panel-field-label" for="ctrigger-position-trigger">Position</label>
            <div class="panel-select-wrap">
              <button type="button" class="panel-select-trigger" id="ctrigger-position-trigger" aria-haspopup="listbox" aria-expanded="false">
                <span class="panel-select-value"></span>
              </button>
              <select id="ctrigger-position" class="panel-select-native" autocomplete="off" tabindex="-1">
                <option value="prepend" selected>Prepend (start)</option>
                <option value="append">Append (end)</option>
              </select>
              <div class="panel-select-dropdown" role="listbox" hidden></div>
            </div>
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
        <div class="panel-utility-card">
          <h3 class="panel-check-subheader">Caption Check (Missing)</h3>
          <div class="panel-row">
            <label class="panel-field-label" for="ccheck-term">Require</label>
            <input type="text" id="ccheck-term" class="panel-input" autocomplete="off" placeholder="word or phrase">
          </div>
          <p class="panel-field-hint cfind-status" id="ccheck-summary" role="status" aria-live="polite"></p>
          <div class="cfind-action-row">
            <button type="button" class="panel-btn-primary" id="ccheck-select" disabled>Select Missing</button>
            <button type="button" class="cfind-btn-secondary" id="ccheck-flag" disabled>Flag Missing</button>
            <button type="button" class="cfind-btn-secondary" id="ccheck-clear-flags" hidden>Clear</button>
          </div>
          <div class="cfind-missing-list" id="ccheck-list" hidden></div>
        </div>
        <div class="panel-utility-card">
          <h3 class="panel-check-subheader">Vary Keyword (%)</h3>
          <div class="panel-row">
            <label class="panel-field-label" for="cvary-target">Target</label>
            <input type="text" id="cvary-target" class="panel-input" autocomplete="off" placeholder="overused word or phrase">
          </div>
          <div class="panel-row cfind-vary-alt-row">
            <label class="panel-field-label" for="cvary-alt">Replace with</label>
            <textarea id="cvary-alt" class="panel-input cfind-vary-textarea" rows="2" autocomplete="off" placeholder="alternative (one per line for multiple)"></textarea>
          </div>
          <div class="cfind-slider-row">
            <span class="panel-field-label">Replace %</span>
            <input type="range" id="cvary-pct" class="popover-slider" min="5" max="100" step="5" value="50" autocomplete="off">
            <span class="cfind-slider-val" id="cvary-pct-val">50%</span>
          </div>
          <p class="panel-field-hint cfind-status" id="cvary-preview"></p>
          <button type="button" class="panel-btn-primary" id="cvary-apply" disabled>Replace Random %</button>
          <p class="panel-field-hint cfind-status" id="cvary-status" role="status" aria-live="polite"></p>
        </div>
      </div>
    `;
  }

  const watermarksPopover = document.getElementById('watermarks-popover');
  if (watermarksPopover) {
    watermarksPopover.innerHTML = `
      <div class="panel-utility-panel">
        <div class="panel-utility-card watermark-card">
          <h3 class="panel-check-subheader">Watermark Detection</h3>
          <p class="panel-field-hint">Scan selected images, or the whole gallery, and flag detected watermarks for review. Runs locally with the bundled model.</p>
          <div class="panel-row">
            <label class="panel-field-label" for="watermark-threshold">Confidence</label>
            <input id="watermark-threshold" class="panel-input panel-input-num" type="number" min="0.01" max="1" step="0.05" value="0.5" autocomplete="off">
          </div>
          <div class="watermark-actions">
            <button type="button" id="watermark-scan-review-btn" class="panel-btn-primary wm-btn-accent">Scan &amp; Review</button>
            <button type="button" id="watermark-scan-btn" class="panel-btn-primary">Scan Only</button>
            <button type="button" id="watermark-clean-btn" class="panel-btn-primary" disabled>Review Flagged</button>
            <button type="button" id="watermark-cancel-btn" class="panel-btn-primary" hidden>Cancel</button>
            <button type="button" id="watermark-clear-flags-btn" class="panel-btn-primary">Clear All Flags</button>
          </div>
          <p id="watermark-status" class="panel-field-hint watermark-status" role="status" aria-live="polite"></p>
        </div>
        <div class="panel-utility-card watermark-card">
          <div class="wm-results-head">
            <h3 class="panel-check-subheader">Detected Watermarks</h3>
            <span id="watermark-results-count" class="wm-count-pill" hidden>0</span>
          </div>
          <div id="watermark-results-grid" class="wm-thumb-grid" hidden></div>
          <p id="watermark-results-empty" class="panel-field-hint wm-empty">Run a scan to list flagged images here.</p>
        </div>
      </div>
    `;
  }

  const healthPopover = document.getElementById('health-popover');
  if (healthPopover) {
    healthPopover.innerHTML = `
      <div class="panel-utility-panel">
        <div class="panel-utility-card dh-card">
          <h3 class="panel-check-subheader">Dataset Health</h3>
          <div id="health-aspect-box" class="dh-aspect-top"></div>
          <div id="health-captions-box" class="dh-aspect-top"></div>
          <p class="panel-field-hint dh-card-hint">Embedding analysis (DINOv2) for near-duplicates, visual outliers, subject hotspots, and aspect entanglement.</p>
          <div class="dh-actions">
            <button type="button" id="health-analyze-btn" class="panel-btn-primary">Analyze Dataset</button>
            <button type="button" id="health-cancel-btn" class="dh-btn-secondary" hidden>Cancel</button>
            <button type="button" id="health-clear-flags-btn" class="dh-btn-secondary">Clear Flags</button>
          </div>
          <div class="dh-progress-wrap" id="health-progress-wrap" hidden>
            <div class="dh-progress-fill" id="health-progress-fill"></div>
          </div>
          <p id="health-status" class="panel-field-hint dh-status" role="status" aria-live="polite"></p>
          <p id="health-stale-note" class="dh-stale-note" hidden>Folder changed since last analysis — click Analyze to refresh.</p>
        </div>
        <div id="health-results" class="dh-results" hidden></div>
      </div>
    `;
  }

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

  function jumpToPath(path) {
    const idx = entries.findIndex((e) => e.path === path);
    if (idx < 0) return;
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
  }

  const healthApi = initDatasetHealth({ jumpToPath });
  const watermarkApi = initWatermarkScan({ jumpToPath });

  const headerToolPairs = [
    ['btn-header-check', 'check-popover'],
    ['btn-header-bookmarks', 'bookmarks-popover'],
    ['btn-header-watchdog', 'watchdog-popover'],
    ['btn-header-captions', 'captions-popover'],
    ['btn-header-watermarks', 'watermarks-popover'],
    ['btn-header-health', 'health-popover'],
  ];
  for (const [btnId, popId] of headerToolPairs) {
    const trigger = document.getElementById(btnId);
    const pop = document.getElementById(popId);
    if (trigger && pop) {
      let buildContent;
      if (popId === 'bookmarks-popover') buildContent = () => renderBookmarkList();
      else if (popId === 'health-popover') buildContent = () => healthApi?.onPopoverOpen?.();
      else if (popId === 'watermarks-popover') buildContent = () => watermarkApi?.onPopoverOpen?.();
      initPopover(trigger, pop, {
        placement: 'bottom-left',
        delay: 0,
        group: 'header-tools',
        buildContent,
      });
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
    const dotEl = document.getElementById('header-bookmarks-dot');
    if (!listEl || !emptyEl) return;
    const paths = getBookmarkedPaths();
    listEl.replaceChildren();
    let rendered = 0;
    for (const path of paths) {
      const idx = entries.findIndex((e) => e.path === path);
      if (idx < 0) continue;
      rendered += 1;
      const row = document.createElement('div');
      row.className = 'panel-bookmark-row';
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'panel-bookmark-name';
      const thumbPath = thumbPaths.get(idx) || thumbPathsByPath.get(path) || path;
      const thumb = document.createElement('img');
      thumb.className = 'panel-bookmark-thumb';
      thumb.src = convertFileSrc(thumbPath);
      thumb.alt = '';
      thumb.loading = 'lazy';
      thumb.decoding = 'async';
      const label = document.createElement('span');
      label.className = 'panel-bookmark-filename';
      const fname = fileNameFromPath(path);
      label.textContent = fname;
      name.setAttribute('data-tooltip', fname);
      name.append(thumb, label);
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
    emptyEl.hidden = rendered > 0;
    if (dotEl) dotEl.hidden = rendered === 0;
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
  if (utilitiesDrawer) initPanelSelects(utilitiesDrawer);
  if (checkPopover) initPanelSelects(checkPopover);
  if (captionsPopover) initPanelSelects(captionsPopover);
  void initWatchdogPanel();
  initCaptionSearchPanel();
}

let refreshBookmarkList = null;
export function refreshBookmarkPanel() {
  refreshBookmarkList?.();
}
