import { EDIT_DATASET_SLOTS } from './editDatasetMatching.js';

const INVALID_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f]/;
const RESERVED_WINDOWS_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function normKey(p) {
  return String(p).replace(/\\/g, '/').toLowerCase();
}

function splitDirAndFile(p) {
  const s = String(p);
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  if (idx < 0) return { dir: '', file: s, sep: '/' };
  return {
    dir: s.slice(0, idx),
    file: s.slice(idx + 1),
    sep: s[idx],
  };
}

function extWithDot(file) {
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(dot) : '';
}

function stemOf(file) {
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(0, dot) : file;
}

function joinPath(dir, sep, file) {
  return dir ? `${dir}${sep}${file}` : file;
}

function formatPaddedIndex(n, padding) {
  if (padding === 0) return String(n);
  return String(n).padStart(padding, '0');
}

/**
 * Atomically renames Edit Dataset triplets together across Control 1, Control 2, and Target
 * (including any matching .txt caption sidecars) using a two-phase temp-name rename with rollback.
 *
 * Guarantees:
 * - Every present slot in a triplet receives the EXACT same base index (plus any configured slot suffix).
 * - Missing slots do NOT shift the numbering of subsequent triplets.
 * - Overlapping renames (e.g. 002 -> 001, 003 -> 002) never collide.
 * - External destination collisions abort before any file is touched.
 * - Any I/O error rolls back all moved files across all 3 folders.
 */
export async function renameEditDatasetTriplets(
  triplets,
  { basename = '', start = 1, padding = 3, suffixes = {} },
  fs,
  onProgress = () => {},
  cancelled = () => false,
) {
  if (!Number.isInteger(start) || start < 0) {
    throw new Error('Start number must be a non-negative integer.');
  }
  if (!Number.isInteger(padding) || padding < 0 || padding > 12) {
    throw new Error('Padding must be an integer from 0 to 12.');
  }
  const base = String(basename ?? '').trim();
  if (INVALID_FILENAME_RE.test(base)) {
    throw new Error('Basename cannot contain filename separators or invalid filename characters.');
  }
  for (const slot of EDIT_DATASET_SLOTS) {
    const suf = String(suffixes?.[slot] ?? '').trim();
    if (INVALID_FILENAME_RE.test(suf)) {
      throw new Error(`Suffix for ${slot} contains invalid filename characters.`);
    }
  }

  /** @type {Array<{ from: string, to: string, isCaption: boolean, tripletIndex: number, slot: string }>} */
  const moves = [];
  const seenSources = new Set();
  const seenDestinations = new Set();

  for (let i = 0; i < triplets.length; i += 1) {
    const triplet = triplets[i];
    const indexStr = formatPaddedIndex(start + i, padding);
    const newBaseStem = `${base}${indexStr}`;

    for (const slot of EDIT_DATASET_SLOTS) {
      const slotEntry = triplet?.slots?.[slot];
      if (!slotEntry?.path) continue;

      const slotSuffix = String(suffixes?.[slot] ?? '').trim();
      const newStem = `${newBaseStem}${slotSuffix}`;
      if (!newStem) {
        throw new Error(`Rename would produce an empty filename for triplet ${triplet.key}.`);
      }
      if (RESERVED_WINDOWS_RE.test(newStem)) {
        throw new Error(`Reserved Windows filename: ${newStem}`);
      }

      const { dir, file, sep } = splitDirAndFile(slotEntry.path);
      const ext = extWithDot(file);
      const oldStem = stemOf(file);
      const newPath = joinPath(dir, sep, `${newStem}${ext}`);

      const fromKey = normKey(slotEntry.path);
      const toKey = normKey(newPath);

      if (seenSources.has(fromKey)) continue;
      if (seenDestinations.has(toKey)) {
        throw new Error(`Duplicate destination path: ${newPath}`);
      }
      seenSources.add(fromKey);
      seenDestinations.add(toKey);

      moves.push({
        from: slotEntry.path,
        to: newPath,
        isCaption: false,
        tripletIndex: i,
        slot,
      });

      const oldCaption = joinPath(dir, sep, `${oldStem}.txt`);
      const newCaption = joinPath(dir, sep, `${newStem}.txt`);
      const capFromKey = normKey(oldCaption);
      const capToKey = normKey(newCaption);
      if (!seenSources.has(capFromKey) && await fs.exists(oldCaption)) {
        if (seenDestinations.has(capToKey)) {
          throw new Error(`Duplicate caption destination path: ${newCaption}`);
        }
        seenSources.add(capFromKey);
        seenDestinations.add(capToKey);
        moves.push({
          from: oldCaption,
          to: newCaption,
          isCaption: true,
          tripletIndex: i,
          slot,
        });
      }
    }
  }

  // Filter out pure no-op moves where exact path (including casing) is unchanged.
  const activeMoves = moves.filter((m) => m.from !== m.to);
  if (activeMoves.length === 0) {
    onProgress(100);
    return {
      tripletsRenamed: 0,
      imagesRenamed: 0,
      captionsRenamed: 0,
      lines: ['All triplet filenames already match the requested numbering.'],
    };
  }

  // Preflight: ensure no destination outside this batch already exists on disk.
  const activeSourceKeys = new Set(activeMoves.map((m) => normKey(m.from)));
  for (const m of activeMoves) {
    if (!activeSourceKeys.has(normKey(m.to)) && await fs.exists(m.to)) {
      throw new Error(`A file already exists at ${m.to}. No files were renamed.`);
    }
  }

  const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const staged = activeMoves.map((m, idx) => {
    const { dir, file, sep } = splitDirAndFile(m.from);
    const ext = extWithDot(file);
    const tmp = joinPath(dir, sep, `.crz_ren_${token}_${idx}${ext}`);
    return { ...m, tmp };
  });

  const totalSteps = staged.length * 2;
  let doneSteps = 0;
  const phase1Done = [];
  const phase2Done = [];

  try {
    // Phase 1: move every source file to its unique temporary path.
    for (const item of staged) {
      if (cancelled()) throw new Error('Cancelled');
      await fs.rename(item.from, item.tmp);
      phase1Done.push(item);
      doneSteps += 1;
      onProgress((doneSteps / totalSteps) * 100);
    }

    // Phase 2: move every temporary path to its final destination.
    for (const item of staged) {
      if (cancelled()) throw new Error('Cancelled');
      await fs.rename(item.tmp, item.to);
      phase2Done.push(item);
      doneSteps += 1;
      onProgress((doneSteps / totalSteps) * 100);
    }
  } catch (error) {
    const rollbackErrors = [];
    // Undo Phase 2 first (to -> tmp)
    for (const item of [...phase2Done].reverse()) {
      try {
        await fs.rename(item.to, item.tmp);
      } catch (rbErr) {
        rollbackErrors.push(`${item.to}: ${rbErr}`);
      }
    }
    // Undo Phase 1 (tmp -> from)
    for (const item of [...phase1Done].reverse()) {
      try {
        await fs.rename(item.tmp, item.from);
      } catch (rbErr) {
        rollbackErrors.push(`${item.tmp}: ${rbErr}`);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(
        `Triplet rename failed (${error.message || error}); could not restore: ${rollbackErrors.join('; ')}`,
      );
    }
    throw error;
  }

  const touchedTriplets = new Set(activeMoves.filter((m) => !m.isCaption).map((m) => m.tripletIndex));
  const imagesRenamed = activeMoves.filter((m) => !m.isCaption).length;
  const captionsRenamed = activeMoves.filter((m) => m.isCaption).length;
  const lines = activeMoves
    .filter((m) => !m.isCaption)
    .map((m) => `${splitDirAndFile(m.from).file} \u2192 ${splitDirAndFile(m.to).file}`);

  return {
    tripletsRenamed: touchedTriplets.size,
    imagesRenamed,
    captionsRenamed,
    lines,
  };
}
