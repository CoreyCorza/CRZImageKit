export function datasetRole(slot, count) {
  return slot === count - 1 ? 'Target' : `Control ${slot + 1}`;
}

// Match names, never positions: a missing file must not shift every later pair.
export function matchDataset(slots, captions = {}, errors = {}) {
  const rows = new Map();
  slots.forEach((entries, slot) => {
    for (const entry of entries) {
      const stem = entry.filename.replace(/\.[^.]+$/, '');
      const key = stem.toLowerCase();
      if (!rows.has(key)) rows.set(key, { key, stem, images: slots.map(() => []) });
      rows.get(key).images[slot].push(entry);
    }
  });
  return [...rows.values()].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
    .map(row => {
      const issues = [];
      row.images.forEach((images, slot) => {
        if (!images.length) issues.push(`Missing ${datasetRole(slot, slots.length)}`);
        if (images.length > 1) issues.push(`Duplicate stem in ${datasetRole(slot, slots.length)}`);
      });
      const targets = row.images.at(-1);
      const target = targets.length === 1 ? targets[0] : null;
      const caption = target ? captions[target.path] : undefined;
      if (target) {
        if (errors[target.path]) issues.push(`Cannot read caption: ${errors[target.path]}`);
        else if (caption === undefined) issues.push('Missing target .txt');
        else if (!caption.trim()) issues.push('Empty target .txt');
      }
      return { ...row, caption, issues };
    });
}
