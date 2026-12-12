export const EDIT_DATASET_SLOTS = ['control1', 'control2', 'target'];

export const EDIT_DATASET_SLOT_LABELS = {
  control1: 'Control 1',
  control2: 'Control 2',
  target: 'Target',
};

export const EDIT_DATASET_SLOT_SHORT = {
  control1: 'C1',
  control2: 'C2',
  target: 'Target',
};

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

// Common Fizgig-style trailing numeric suffixes (e.g. 001_1, 002_2).
const AUTO_SUFFIX_RE = /^(.+)_([0-9]+)$/;

export function stemOfFilename(filename) {
  if (!filename) return '';
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return filename;
  return filename.slice(0, dot);
}

function stripExplicitSuffix(stem, suffix) {
  const s = (suffix || '').trim();
  if (!s) return stem;
  if (
    stem.length > s.length &&
    stem.slice(stem.length - s.length).toLowerCase() === s.toLowerCase()
  ) {
    return stem.slice(0, stem.length - s.length);
  }
  return stem;
}

function normalizeMatchKey(stem, suffix) {
  const base = stripExplicitSuffix(stem, suffix);
  return {
    key: base.toLowerCase(),
    display: base,
  };
}

/**
 * Pairs images across Control 1, Control 2, and Target folders into triplets by filename stem.
 *
 * - Exact stem matches (case-insensitive, ignoring file extension) always win first.
 * - Optional per-slot suffixes (e.g. control2: '_1' for Fizgig) are stripped before matching.
 * - When a slot has no explicit suffix configured, unmatched files ending in `_<digits>`
 *   (e.g. `001_1` in Control 2) automatically pair into an existing base key (`001`) if
 *   that slot is currently empty for `001`.
 * - Missing images are NEVER skipped: every base key present in any folder produces a triplet
 *   with `missingSlots` listing whichever folders do not have a matching file.
 */
export function buildEditDatasetTriplets(
  { control1 = [], control2 = [], target = [] } = {},
  suffixes = {},
) {
  const inputs = { control1, control2, target };
  const byKey = new Map();

  function ensureRecord(key, display) {
    let rec = byKey.get(key);
    if (!rec) {
      rec = {
        key,
        display,
        slots: { control1: null, control2: null, target: null },
      };
      byKey.set(key, rec);
    }
    return rec;
  }

  // Pass 1: exact stem match (after applying any explicit slot suffix).
  for (const slot of EDIT_DATASET_SLOTS) {
    const slotSuffix = suffixes?.[slot] || '';
    for (const entry of inputs[slot] || []) {
      const stem = stemOfFilename(entry.filename);
      const { key, display } = normalizeMatchKey(stem, slotSuffix);
      if (!key) continue;
      const rec = ensureRecord(key, display);
      if (!rec.slots[slot]) {
        rec.slots[slot] = entry;
      }
    }
  }

  // Pass 2: smart Fizgig fallback for slots without an explicit suffix.
  // Only re-homes entries that are alone in a `<base>_<digits>` record when
  // `<base>` already exists in another folder and has an empty spot for this slot.
  const keysToDelete = [];
  for (const [key, rec] of byKey.entries()) {
    const presentSlots = EDIT_DATASET_SLOTS.filter((s) => rec.slots[s] !== null);
    if (presentSlots.length !== 1) continue;
    const onlySlot = presentSlots[0];
    if ((suffixes?.[onlySlot] || '').trim()) continue;

    const match = AUTO_SUFFIX_RE.exec(rec.display);
    if (!match) continue;
    const baseDisplay = match[1];
    const baseKey = baseDisplay.toLowerCase();
    const baseRec = byKey.get(baseKey);
    if (!baseRec) continue;
    if (baseRec.slots[onlySlot] !== null) continue;

    baseRec.slots[onlySlot] = rec.slots[onlySlot];
    keysToDelete.push(key);
  }
  for (const key of keysToDelete) {
    byKey.delete(key);
  }

  // Sort naturally by display stem (001, 002, ..., 057, 100).
  const sortedRecords = [...byKey.values()].sort((a, b) =>
    naturalCollator.compare(a.display, b.display),
  );

  const flatEntries = [];
  const seenPaths = new Set();
  let completeCount = 0;
  let incompleteCount = 0;
  let missingSlotCount = 0;

  const triplets = sortedRecords.map((rec, index) => {
    const missingSlots = EDIT_DATASET_SLOTS.filter((s) => !rec.slots[s]);
    const complete = missingSlots.length === 0;
    if (complete) completeCount += 1;
    else {
      incompleteCount += 1;
      missingSlotCount += missingSlots.length;
    }

    let sizeBytes = 0;
    for (const slot of EDIT_DATASET_SLOTS) {
      const slotEntry = rec.slots[slot];
      if (!slotEntry) continue;
      sizeBytes += slotEntry.size_bytes || 0;
      if (slotEntry.path && !seenPaths.has(slotEntry.path)) {
        seenPaths.add(slotEntry.path);
        flatEntries.push({
          ...slotEntry,
          index: flatEntries.length,
        });
      }
    }

    const primary = rec.slots.target || rec.slots.control1 || rec.slots.control2;

    return {
      index,
      key: rec.display,
      filename: primary?.filename || rec.display,
      path: primary?.path || '',
      size_bytes: sizeBytes,
      isTriplet: true,
      slots: {
        control1: rec.slots.control1,
        control2: rec.slots.control2,
        target: rec.slots.target,
      },
      missingSlots,
      complete,
    };
  });

  return {
    triplets,
    flatEntries,
    stats: {
      total: triplets.length,
      complete: completeCount,
      incomplete: incompleteCount,
      missingSlotCount,
    },
  };
}
