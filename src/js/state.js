export let entries = [];
export const thumbPaths = new Map();
export const thumbDims = new Map();
export const thumbPathsByPath = new Map();
export const thumbDimsByPath = new Map();
export const tripletSlotIndexByPath = new Map();
export const editDatasetLoadedPaths = new Set();
export let editDatasetTotalImages = 0;
export let editDatasetIncompleteCount = 0;
export let currentScanId = 0;
export let currentFolder = null;
export let lastSingleFolder = null;

export function setEntries(v) { entries = v; }
export function setCurrentScanId(v) { currentScanId = v; }
export function setCurrentFolder(v) { currentFolder = v; }
export function setLastSingleFolder(v) { lastSingleFolder = v; }
export function setEditDatasetTotalImages(v) { editDatasetTotalImages = v; }
export function setEditDatasetIncompleteCount(v) { editDatasetIncompleteCount = v; }

export const CELL_GAP = 6;
export const CELL_SIZE_MIN = 80;
export const CELL_SIZE_MAX = 800;
export const BUFFER_ROWS = 3;

const SETTINGS_KEY = 'crz-imagekit-settings';

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
  } catch { return {}; }
}

const saved = loadSettings();

/** Utilities is the sole remaining side-panel page (all other tools live in the top bar). */
const SIDE_PANEL_PAGE_MAX = 0;

function migrateSidePanelPage() {
  return 0;
}

function clampSidePanelPage(i) {
  if (!Number.isFinite(i)) return 0;
  return Math.max(0, Math.min(SIDE_PANEL_PAGE_MAX, i));
}

export const CAPTION_TEXT_HEIGHT_MIN = 36;
export const CAPTION_TEXT_HEIGHT_MAX = 600;

function clampCaptionTextHeight(n) {
  if (!Number.isFinite(n)) return 52;
  return Math.max(CAPTION_TEXT_HEIGHT_MIN, Math.min(CAPTION_TEXT_HEIGHT_MAX, Math.round(n)));
}

export const CAPTION_FONT_SIZE_MIN = 10;
export const CAPTION_FONT_SIZE_MAX = 30;

function clampCaptionFontSize(n) {
  if (!Number.isFinite(n)) return 11; // matches --text-size-small
  return Math.max(CAPTION_FONT_SIZE_MIN, Math.min(CAPTION_FONT_SIZE_MAX, Math.round(n)));
}

export const THEME_LIGHTNESS_DEFAULT = 22.0;
export const THEME_LIGHTNESS_MIN = 14;
export const THEME_LIGHTNESS_MAX = 34;

export const THEME_HUE_DEFAULT = 277;
export const THEME_HUE_MIN = 0;
export const THEME_HUE_MAX = 360;

export const THEME_CHROMA_DEFAULT = 0.011;
export const THEME_CHROMA_MIN = 0;
export const THEME_CHROMA_MAX = 0.035;

export const THEME_BACKGROUND_DEFAULT = 'graph';
export const THEME_BACKGROUND_OPTIONS = [
  { id: 'graph', label: 'Proximity Graph' },
  { id: 'topo', label: 'Topographic Contours' },
  { id: 'lattice', label: 'Warped Lattice' },
  { id: 'stars', label: 'Starfield Parallax' },
  { id: 'solid', label: 'Solid' },
];

const VALID_THEME_BACKGROUNDS = new Set(THEME_BACKGROUND_OPTIONS.map((o) => o.id));

function clampThemeBackground(v) {
  return typeof v === 'string' && VALID_THEME_BACKGROUNDS.has(v) ? v : THEME_BACKGROUND_DEFAULT;
}

function clampThemeLightness(n) {
  if (!Number.isFinite(n)) return THEME_LIGHTNESS_DEFAULT;
  const clamped = Math.max(THEME_LIGHTNESS_MIN, Math.min(THEME_LIGHTNESS_MAX, n));
  return Math.round(clamped * 10) / 10;
}

function clampThemeHue(n) {
  if (!Number.isFinite(n)) return THEME_HUE_DEFAULT;
  return Math.max(THEME_HUE_MIN, Math.min(THEME_HUE_MAX, Math.round(n)));
}

function clampThemeChroma(n) {
  if (!Number.isFinite(n)) return THEME_CHROMA_DEFAULT;
  const clamped = Math.max(THEME_CHROMA_MIN, Math.min(THEME_CHROMA_MAX, n));
  return Math.round(clamped * 1000) / 1000;
}

function clampCellSize(n) {
  if (!Number.isFinite(n)) return 160;
  return Math.max(CELL_SIZE_MIN, Math.min(CELL_SIZE_MAX, Math.round(n)));
}

export let highResThumbs = saved.highResThumbs ?? true;
export let fullThumbs = saved.fullThumbs ?? true;
export let panelOpen = saved.panelOpen ?? false;
export let panelWidth = saved.panelWidth ?? 340;
export let sidePanelPage = clampSidePanelPage(migrateSidePanelPage(saved.sidePanelPage));
export let captionMode = saved.captionMode ?? false;
export let themeLightness = clampThemeLightness(
  saved.themeLightness !== undefined ? Number(saved.themeLightness) : THEME_LIGHTNESS_DEFAULT
);
export let themeHue = clampThemeHue(
  saved.themeHue !== undefined ? Number(saved.themeHue) : THEME_HUE_DEFAULT
);
export let themeChroma = clampThemeChroma(
  saved.themeChroma !== undefined ? Number(saved.themeChroma) : THEME_CHROMA_DEFAULT
);
export let themeBackground = clampThemeBackground(saved.themeBackground);
export let pinnedPreviewPalette = saved.pinnedPreviewPalette ?? false;
export let autocaptionAutoCollapse = saved.autocaptionAutoCollapse ?? true;
export let moveToRoot = typeof saved.moveToRoot === 'string' ? saved.moveToRoot : '';
export let editDatasetEnabled = false;
export let editDatasetSyncCaptions = saved.editDatasetSyncCaptions ?? false;
export const editDatasetFolders = {
  control1: typeof saved.editDatasetFolders?.control1 === 'string' ? saved.editDatasetFolders.control1 : '',
  control2: typeof saved.editDatasetFolders?.control2 === 'string' ? saved.editDatasetFolders.control2 : '',
  target: typeof saved.editDatasetFolders?.target === 'string' ? saved.editDatasetFolders.target : '',
};
export const editDatasetSuffixes = {
  control1: typeof saved.editDatasetSuffixes?.control1 === 'string' ? saved.editDatasetSuffixes.control1 : '',
  control2: typeof saved.editDatasetSuffixes?.control2 === 'string' ? saved.editDatasetSuffixes.control2 : '',
  target: typeof saved.editDatasetSuffixes?.target === 'string' ? saved.editDatasetSuffixes.target : '',
};

export function areEditDatasetFoldersReady() {
  return Boolean(
    editDatasetFolders.control1.trim()
    && editDatasetFolders.control2.trim()
    && editDatasetFolders.target.trim()
  );
}

export function isEditDatasetActive() {
  return editDatasetEnabled && areEditDatasetFoldersReady();
}

// Separate gallery layout profiles for Normal mode vs Edit Dataset mode.
const normalGallerySettings = {
  cellSize: clampCellSize(Number(saved.cellSize ?? 160)),
  captionTextHeight: clampCaptionTextHeight(Number(saved.captionTextHeight)),
  captionFontSize: clampCaptionFontSize(Number(saved.captionFontSize)),
};

const savedEdGallery = saved.editDatasetGallerySettings || {};
const editDatasetGallerySettings = {
  cellSize: clampCellSize(Number(savedEdGallery.cellSize ?? normalGallerySettings.cellSize)),
  captionTextHeight: clampCaptionTextHeight(Number(savedEdGallery.captionTextHeight ?? normalGallerySettings.captionTextHeight)),
  captionFontSize: clampCaptionFontSize(Number(savedEdGallery.captionFontSize ?? normalGallerySettings.captionFontSize)),
};

function activeGallerySettings() {
  return isEditDatasetActive() ? editDatasetGallerySettings : normalGallerySettings;
}

export let CELL_SIZE = activeGallerySettings().cellSize;
export let captionTextHeight = activeGallerySettings().captionTextHeight;
export let captionFontSize = activeGallerySettings().captionFontSize;

export function syncActiveGallerySettings() {
  const profile = activeGallerySettings();
  CELL_SIZE = profile.cellSize;
  captionTextHeight = profile.captionTextHeight;
  captionFontSize = profile.captionFontSize;
  applyCaptionTextHeightToDom();
  applyCaptionFontSizeToDom();
}

export function setEditDatasetEnabled(v) {
  editDatasetEnabled = !!v;
  syncActiveGallerySettings();
  saveSettings();
}

export function setEditDatasetSyncCaptions(v) {
  editDatasetSyncCaptions = !!v;
  saveSettings();
}

export function setEditDatasetFolder(slot, value) {
  if (!(slot in editDatasetFolders)) return;
  editDatasetFolders[slot] = typeof value === 'string' ? value.trim() : '';
  syncActiveGallerySettings();
  saveSettings();
}

export function setEditDatasetSuffix(slot, value) {
  if (!(slot in editDatasetSuffixes)) return;
  editDatasetSuffixes[slot] = typeof value === 'string' ? value.trim() : '';
  saveSettings();
}

export function clearEditDatasetFolders() {
  editDatasetFolders.control1 = '';
  editDatasetFolders.control2 = '';
  editDatasetFolders.target = '';
  syncActiveGallerySettings();
  saveSettings();
}

export function setCellSize(v) {
  const n = clampCellSize(typeof v === 'number' ? v : Number(v));
  activeGallerySettings().cellSize = n;
  CELL_SIZE = n;
}
export function setHighResThumbs(v) { highResThumbs = v; }
export function setFullThumbs(v) { fullThumbs = v; }
export function setMoveToRoot(v) {
  moveToRoot = v || '';
  saveSettings();
  window.dispatchEvent(new CustomEvent('move-root-changed', { detail: { root: moveToRoot } }));
}
export function setPinnedPreviewPalette(v) {
  pinnedPreviewPalette = !!v;
  saveSettings();
  window.dispatchEvent(new CustomEvent('preview-palette-setting-changed', {
    detail: { enabled: pinnedPreviewPalette },
  }));
}
export function setAutocaptionAutoCollapse(v) {
  autocaptionAutoCollapse = !!v;
  saveSettings();
}
export function setPanelOpen(v) { panelOpen = v; }
export function setPanelWidth(v) { panelWidth = v; }
export function setSidePanelPage(v) {
  sidePanelPage = clampSidePanelPage(v);
  saveSettings();
}

export function setCaptionMode(v) {
  captionMode = !!v;
  saveSettings();
}

export function setCaptionTextHeight(v) {
  const n = clampCaptionTextHeight(typeof v === 'number' ? v : Number(v));
  activeGallerySettings().captionTextHeight = n;
  captionTextHeight = n;
  if (gridContainer) {
    gridContainer.style.setProperty('--caption-textarea-height', `${n}px`);
  }
}

export function applyCaptionTextHeightToDom() {
  if (gridContainer) {
    gridContainer.style.setProperty('--caption-textarea-height', `${captionTextHeight}px`);
  }
}

export function setCaptionFontSize(v) {
  const n = clampCaptionFontSize(typeof v === 'number' ? v : Number(v));
  activeGallerySettings().captionFontSize = n;
  captionFontSize = n;
  if (gridContainer) {
    gridContainer.style.setProperty('--caption-textarea-font-size', `${n}px`);
  }
  if (typeof document !== 'undefined' && document.documentElement?.style) {
    // Also publish at the document root so caption inputs outside the grid (e.g.
    // the image viewer's caption box) track the same font-size slider.
    document.documentElement.style.setProperty('--caption-textarea-font-size', `${n}px`);
  }
}

export function applyCaptionFontSizeToDom() {
  if (gridContainer) {
    gridContainer.style.setProperty('--caption-textarea-font-size', `${captionFontSize}px`);
  }
  if (typeof document !== 'undefined' && document.documentElement?.style) {
    document.documentElement.style.setProperty('--caption-textarea-font-size', `${captionFontSize}px`);
  }
}

function notifyThemeChanged() {
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('theme-changed', {
      detail: {
        lightness: themeLightness,
        hue: themeHue,
        chroma: themeChroma,
        background: themeBackground,
      },
    }));
  }
}

export function applyThemeToDom() {
  if (typeof document !== 'undefined' && document.documentElement?.style) {
    document.documentElement.style.setProperty('--surface-l', `${themeLightness}%`);
    document.documentElement.style.setProperty('--surface-h', String(themeHue));
    document.documentElement.style.setProperty('--surface-c', String(themeChroma));
    document.documentElement.dataset.themeBg = themeBackground;
  }
  notifyThemeChanged();
}

export function setThemeLightness(v) {
  themeLightness = clampThemeLightness(typeof v === 'number' ? v : Number(v));
  applyThemeToDom();
}

export function setThemeHue(v) {
  themeHue = clampThemeHue(typeof v === 'number' ? v : Number(v));
  applyThemeToDom();
}

export function setThemeChroma(v) {
  themeChroma = clampThemeChroma(typeof v === 'number' ? v : Number(v));
  applyThemeToDom();
}

export function setThemeBackground(v) {
  themeBackground = clampThemeBackground(v);
  applyThemeToDom();
  saveSettings();
}

export function resetTheme() {
  themeLightness = THEME_LIGHTNESS_DEFAULT;
  themeHue = THEME_HUE_DEFAULT;
  themeChroma = THEME_CHROMA_DEFAULT;
  themeBackground = THEME_BACKGROUND_DEFAULT;
  applyThemeToDom();
  saveSettings();
}

export function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({
    cellSize: normalGallerySettings.cellSize,
    highResThumbs,
    fullThumbs,
    panelWidth,
    panelOpen,
    sidePanelPage,
    captionMode,
    captionTextHeight: normalGallerySettings.captionTextHeight,
    captionFontSize: normalGallerySettings.captionFontSize,
    editDatasetGallerySettings: { ...editDatasetGallerySettings },
    themeLightness,
    themeHue,
    themeChroma,
    themeBackground,
    pinnedPreviewPalette,
    autocaptionAutoCollapse,
    moveToRoot,
    editDatasetSyncCaptions,
    editDatasetFolders: { ...editDatasetFolders },
    editDatasetSuffixes: { ...editDatasetSuffixes },
  }));
}

export let interactionMode = 'pointer';
export const selectedIndices = new Set();
export function setInteractionMode(v) { interactionMode = v; }

// DOM refs
export const btnMenu = document.getElementById('btn-menu');
export const sidePanel = document.getElementById('side-panel');
export const sidePanelInner = document.getElementById('side-panel-inner');
export const sidePanelHandle = document.getElementById('side-panel-handle');
export const btnRefresh = document.getElementById('btn-refresh');
export const btnGroup = document.getElementById('btn-group');
export const folderPathEl = document.getElementById('folder-path');
export const imageCountEl = document.getElementById('image-count');
export const appContent = document.querySelector('.app-content');
export const gridContainer = document.getElementById('grid-container');
export const gridSpacer = document.getElementById('grid-spacer');
export const gridViewport = document.getElementById('grid-viewport');
export const emptyState = document.getElementById('empty-state');
export const progressBar = document.getElementById('progress-bar');
export const btnClearSelection = document.getElementById('btn-clear-selection');
export const btnSelectAll = document.getElementById('btn-select-all');
export const btnCaption = document.getElementById('btn-caption');

/* ── Bookmarks (per folder, localStorage) ── */

const BOOKMARKS_KEY = 'crz-imagekit-bookmarks-v1';
let bookmarksByFolder = {};
try {
  bookmarksByFolder = JSON.parse(localStorage.getItem(BOOKMARKS_KEY) || '{}') || {};
} catch {
  bookmarksByFolder = {};
}

function persistBookmarks() {
  localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarksByFolder));
}

export function getBookmarkedPaths() {
  const f = currentFolder;
  if (!f || !bookmarksByFolder[f]) return [];
  return bookmarksByFolder[f];
}

export function isBookmarked(filePath) {
  const f = currentFolder;
  if (!f || !filePath || !bookmarksByFolder[f]) return false;
  return bookmarksByFolder[f].includes(filePath);
}

export function toggleBookmark(filePath) {
  const f = currentFolder;
  if (!f || !filePath) return false;
  if (!bookmarksByFolder[f]) bookmarksByFolder[f] = [];
  const arr = bookmarksByFolder[f];
  const idx = arr.indexOf(filePath);
  if (idx >= 0) {
    arr.splice(idx, 1);
    if (arr.length === 0) delete bookmarksByFolder[f];
    persistBookmarks();
    return false;
  }
  arr.push(filePath);
  persistBookmarks();
  return true;
}

export function removeBookmark(filePath) {
  const f = currentFolder;
  if (!f || !filePath || !bookmarksByFolder[f]) return;
  const arr = bookmarksByFolder[f];
  const idx = arr.indexOf(filePath);
  if (idx >= 0) {
    arr.splice(idx, 1);
    if (arr.length === 0) delete bookmarksByFolder[f];
    persistBookmarks();
  }
}

export function clearBookmarks() {
  const f = currentFolder;
  if (!f) return;
  delete bookmarksByFolder[f];
  persistBookmarks();
}

export function removeBookmarksForPaths(filePaths) {
  const f = currentFolder;
  if (!f || !filePaths || !bookmarksByFolder[f]) return;
  const remove = new Set(filePaths);
  bookmarksByFolder[f] = bookmarksByFolder[f].filter((p) => !remove.has(p));
  if (bookmarksByFolder[f].length === 0) delete bookmarksByFolder[f];
  persistBookmarks();
}

const CAPTIONS_KEY = 'crz-imagekit-captions-v1';

/* Subscribers notified whenever a caption changes (grid, viewer, autocaption,
   find & replace) so views like the Captions search panel can refresh. */
const captionChangeListeners = new Set();
export function onCaptionChanged(fn) {
  captionChangeListeners.add(fn);
  return () => captionChangeListeners.delete(fn);
}
function emitCaptionChanged() {
  for (const fn of captionChangeListeners) fn();
}

let captionsDirty = false;
let captionsByFolder = {};
try {
  captionsByFolder = JSON.parse(localStorage.getItem(CAPTIONS_KEY) || '{}') || {};
} catch {
  captionsByFolder = {};
}

function persistCaptions() {
  // Sidecars are authoritative. Avoid allocating a huge JSON string for an
  // optional localStorage cache that cannot fit in the browser's quota anyway.
  let characters = 0;
  for (const folder in captionsByFolder) {
    characters += folder.length;
    for (const path in captionsByFolder[folder]) {
      characters += path.length + captionsByFolder[folder][path].length + 8;
      if (characters > 1_000_000) {
        try { localStorage.removeItem(CAPTIONS_KEY); } catch { /* optional cache */ }
        return;
      }
    }
  }
  try {
    localStorage.setItem(CAPTIONS_KEY, JSON.stringify(captionsByFolder));
  } catch {
    // localStorage quota exceeded — captions are safe in sidecar .txt files
    try {
      // Evict all folders except current to reclaim space, then retry
      const pruned = {};
      if (currentFolder && captionsByFolder[currentFolder]) {
        pruned[currentFolder] = captionsByFolder[currentFolder];
      }
      localStorage.setItem(CAPTIONS_KEY, JSON.stringify(pruned));
    } catch {
      // Still too large; skip localStorage — sidecar files are the source of truth
    }
  }
}

export function areCaptionsDirty() { return captionsDirty; }
export function markCaptionsDirty() { captionsDirty = true; }
export function markCaptionsSaved() { captionsDirty = false; }

export function getCaptionForPath(filePath) {
  const f = currentFolder;
  if (!f || !filePath) return '';
  const bag = captionsByFolder[f];
  if (!bag) return '';
  return bag[filePath] || '';
}

/** Remove in-memory captions for deleted file paths (current folder). */
export function removeCaptionsForPaths(filePaths) {
  const f = currentFolder;
  if (!f || !filePaths || !captionsByFolder[f]) return;
  const bag = captionsByFolder[f];
  let changed = false;
  for (const p of filePaths) {
    if (p && Object.prototype.hasOwnProperty.call(bag, p)) {
      delete bag[p];
      changed = true;
    }
  }
  if (changed) {
    if (Object.keys(bag).length === 0) {
      delete captionsByFolder[f];
    }
    persistCaptions();
  }
}

export function setCaptionForPath(filePath, text) {
  const f = currentFolder;
  if (!f || !filePath) return;
  if (!captionsByFolder[f]) {
    if (!text) return;
    captionsByFolder[f] = {};
  }
  if (!text) {
    delete captionsByFolder[f][filePath];
    if (Object.keys(captionsByFolder[f]).length === 0) {
      delete captionsByFolder[f];
    }
  } else {
    captionsByFolder[f][filePath] = text;
  }
  persistCaptions();
  emitCaptionChanged();
}

export function setCaptionsForPathsBatch(filePaths, text) {
  const f = currentFolder;
  if (!f || !filePaths || filePaths.length === 0) return;
  if (!text) {
    const bag = captionsByFolder[f];
    if (!bag) return;
    for (const p of filePaths) {
      if (p) delete bag[p];
    }
    if (Object.keys(bag).length === 0) delete captionsByFolder[f];
  } else {
    captionsByFolder[f] ??= {};
    const bag = captionsByFolder[f];
    for (const p of filePaths) {
      if (p) bag[p] = text;
    }
  }
  persistCaptions();
  emitCaptionChanged();
}

/** Apply confirmed disk writes without serializing every caption per image. */
export function applySavedCaptionBatch(folder, captions) {
  if (!Object.keys(captions).length) return;
  captionsByFolder[folder] ??= {};
  Object.assign(captionsByFolder[folder], captions);
}

export function finishSavedCaptionBatches() {
  persistCaptions();
  emitCaptionChanged();
}

/** Replace a folder's cached captions with its current sidecar .txt contents. */
export function replaceSidecarCaptionsFromDisk(folder, pathToText) {
  if (!folder || !pathToText || typeof pathToText !== 'object') return;
  const bag = {};
  for (const [p, t] of Object.entries(pathToText)) {
    const s = t == null ? '' : String(t);
    if (s) bag[p] = s;
  }
  if (Object.keys(bag).length) captionsByFolder[folder] = bag;
  else delete captionsByFolder[folder];
  persistCaptions();
  emitCaptionChanged();
}

export const verifyFlaggedPaths = new Set();

export function setVerifyFlagged(path, reason) {
  verifyFlaggedPaths.add(path);
  verifyReasons.set(path, reason);
}

export function clearVerifyFlagged(path) {
  verifyFlaggedPaths.delete(path);
  verifyReasons.delete(path);
}

export function clearAllVerifyFlags() {
  verifyFlaggedPaths.clear();
  verifyReasons.clear();
}

export const verifyReasons = new Map();
