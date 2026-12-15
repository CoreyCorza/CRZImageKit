import { entries, thumbDims } from './state.js';

function getCheckPanel() {
  return document.getElementById('check-popover') || document.getElementById('side-panel-inner');
}

function anyCheckOverlayEnabled() {
  const p = getCheckPanel();
  if (!p) return false;
  return (
    p.querySelector('#check-formats')?.checked === true
    || p.querySelector('#check-sequence')?.checked === true
    || p.querySelector('#check-max-longest-side')?.checked === true
  );
}

function normalizeExtForCompare(ext) {
  const s = (ext || '').toLowerCase();
  if (s === 'jpeg' || s === 'jpe') return 'jpg';
  if (s === 'tif') return 'tiff';
  return s;
}

function stemFromEntryFilename(name) {
  const i = name.lastIndexOf('.');
  if (i <= 0) return name;
  return name.slice(0, i);
}

function extFromFileName(name) {
  const i = name.lastIndexOf('.');
  if (i <= 0) return '';
  return name.slice(i + 1);
}

/**
 * @param {string} stem
 * @param {string} base
 * @param {number} padding
 */
function parseIndexFromStem(stem, base, padding) {
  if (!stem.startsWith(base)) return null;
  const numPart = stem.slice(base.length);
  if (numPart.length === 0) return null;
  if (padding > 0) {
    if (numPart.length !== padding) return null;
    if (!/^\d+$/.test(numPart)) return null;
    const n = parseInt(numPart, 10);
    return Number.isFinite(n) ? n : null;
  }
  if ([...numPart].every((c) => c >= '0' && c <= '9')) {
    const n = parseInt(numPart, 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function addReason(/** @type {Map<number, string[]>} */ m, i, s) {
  if (!m.has(i)) m.set(i, []);
  const arr = m.get(i);
  if (!arr.includes(s)) arr.push(s);
}

function formatFlaggedIndices() {
  if (entries.length === 0) return new Set();
  const keys = entries.map((e) => {
    const ext = extFromFileName(e.filename);
    return normalizeExtForCompare(ext);
  });
  const counts = new Map();
  for (const k of keys) {
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  if (counts.size <= 1) return new Set();
  let maxC = 0;
  for (const c of counts.values()) {
    if (c > maxC) maxC = c;
  }
  const leaders = [...counts.keys()]
    .filter((k) => counts.get(k) === maxC)
    .sort();
  const dominant = leaders[0];
  const s = new Set();
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] !== dominant) s.add(i);
  }
  return s;
}

/**
 * @returns {Map<number, string[]>}
 */
function sequenceReasonsByIndex(basename, padding) {
  const m = new Map();
  if (!Number.isInteger(padding) || padding < 0 || padding > 12) {
    return m;
  }
  const base = String(basename).trim();
  const byIndex = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const name = entries[i].filename;
    const stem = stemFromEntryFilename(name);
    if (!stem) {
      addReason(m, i, 'Name');
      continue;
    }
    const idx = parseIndexFromStem(stem, base, padding);
    if (idx == null) {
      addReason(m, i, 'Name');
      continue;
    }
    if (!byIndex.has(idx)) {
      byIndex.set(idx, []);
    }
    byIndex.get(idx).push(i);
  }
  for (const arr of byIndex.values()) {
    if (arr.length > 1) {
      for (const j of arr) {
        addReason(m, j, 'Duplicate index');
      }
    }
  }
  return m;
}

function readPanelForOverlay() {
  const p = getCheckPanel();
  if (!p) return null;
  const basename = p.querySelector('#check-base')?.value ?? '';
  const padding = parseInt(p.querySelector('#check-padding')?.value, 10);
  const px = parseInt(p.querySelector('#check-max-longest-side-px')?.value, 10);
  const mode = p.querySelector('#check-longest-side-mode')?.value ?? 'exceeds';
  const longestSideExceedsThreshold = mode !== 'below';
  return { basename, padding, px, longestSideExceedsThreshold };
}

/**
 * Map of entry index → list of short labels for each failed live check.
 * @returns {Map<number, string[]>}
 */
export function computeAllLiveCheckReasonsMap() {
  const combined = new Map();
  if (entries.length === 0 || !anyCheckOverlayEnabled()) {
    return combined;
  }
  const p = getCheckPanel();
  if (!p) return combined;
  const fmtOn = p.querySelector('#check-formats')?.checked === true;
  const seqOn = p.querySelector('#check-sequence')?.checked === true;
  const dimOn = p.querySelector('#check-max-longest-side')?.checked === true;
  if (!fmtOn && !seqOn && !dimOn) return combined;

  const panel = readPanelForOverlay();
  if (!panel) return combined;

  if (fmtOn) {
    for (const i of formatFlaggedIndices()) {
      addReason(combined, i, 'Extension');
    }
  }
  if (seqOn) {
    const sm = sequenceReasonsByIndex(panel.basename, panel.padding);
    for (const [i, arr] of sm) {
      for (const r of arr) {
        addReason(combined, i, r);
      }
    }
  }
  if (dimOn) {
    const limit = panel.px;
    if (Number.isInteger(limit) && limit >= 1) {
      const exceeds = panel.longestSideExceedsThreshold;
      for (let i = 0; i < entries.length; i += 1) {
        const d = thumbDims.get(i);
        if (!d) continue;
        const longest = Math.max(d.width, d.height);
        const bad = exceeds ? longest > limit : longest < limit;
        if (bad) {
          const label = exceeds ? `>${limit}px` : `< ${limit}px`;
          addReason(combined, i, label);
        }
      }
    }
  }
  return combined;
}

/**
 * @returns {Set<number>}
 */
export function computeCheckAlertIndices() {
  return new Set(computeAllLiveCheckReasonsMap().keys());
}
