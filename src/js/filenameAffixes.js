/** Rename image stems and their caption sidecars, after checking the entire batch. */
export async function renameWithAffixes(paths, prefix, suffix, fs, onProgress = () => {}, cancelled = () => false, operation = 'add') {
  if (!prefix && !suffix) throw new Error('Enter a prefix or suffix.');
  if (operation !== 'add' && operation !== 'remove') throw new Error(`Unknown prefix / suffix operation: ${operation}`);
  if (/[<>:"/\\|?*\x00-\x1f]/.test(prefix + suffix)) {
    throw new Error('Prefix and suffix cannot contain filename separators or invalid filename characters.');
  }
  const key = (p) => p.replace(/\\/g, '/').toLowerCase();
  const mappings = new Map();
  const moves = new Map();
  const destinations = new Set();
  function addMove(from, to) {
    if (moves.has(key(from))) return;
    if (destinations.has(key(to))) throw new Error(`Duplicate destination: ${to}`);
    destinations.add(key(to));
    moves.set(key(from), [from, to]);
  }
  for (const path of paths) {
    const split = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1;
    const dot = path.lastIndexOf('.');
    if (dot < split) throw new Error(`Image has no extension: ${path}`);
    const stem = path.slice(split, dot);
    // For removal, only rename files that have every requested affix.
    if (operation === 'remove' &&
      ((prefix && !stem.startsWith(prefix)) || (suffix && !stem.endsWith(suffix)))) continue;
    const newStem = operation === 'add'
      ? prefix + stem + suffix
      : stem.slice(prefix.length, stem.length - suffix.length);
    if (!newStem) throw new Error(`Removing prefix / suffix would leave an empty filename: ${path}`);
    const destination = path.slice(0, split) + newStem + path.slice(dot);
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(newStem)) {
      throw new Error(`Reserved filename: ${newStem}`);
    }
    mappings.set(path, destination);
    addMove(path, destination);
    const caption = path.slice(0, dot) + '.txt';
    if (await fs.exists(caption)) addMove(caption, path.slice(0, split) + newStem + '.txt');
  }
  for (const [, to] of moves.values()) {
    if (await fs.exists(to)) throw new Error(`A file already exists at ${to}. No files were renamed.`);
  }
  const completed = [];
  try {
    for (const [from, to] of moves.values()) {
      if (cancelled()) throw new Error('Cancelled');
      // Recheck in case another process created the destination during preflight.
      if (await fs.exists(to)) throw new Error(`A file already exists at ${to}`);
      await fs.rename(from, to);
      completed.push([from, to]);
      onProgress(completed.length / moves.size * 100);
    }
  } catch (error) {
    const failures = [];
    for (const [from, to] of completed.reverse()) {
      try {
        if (await fs.exists(from)) throw new Error('Original path is occupied');
        await fs.rename(to, from);
      } catch (rollbackError) {
        failures.push(`${to}: ${rollbackError}`);
      }
    }
    if (failures.length) throw new Error(`Rename failed (${error}); could not restore: ${failures.join('; ')}`);
    throw error;
  }
  return mappings;
}
