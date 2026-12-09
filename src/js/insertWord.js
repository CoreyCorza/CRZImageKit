export function insertionPaths(entries, selectedIndices) {
  // A nonempty selection must never fall back to the whole folder.
  const targets = selectedIndices.size
    ? [...selectedIndices].map((index) => entries[index]).filter(Boolean)
    : entries;
  return targets.map((entry) => entry.path);
}

export async function insertInBatches({ paths, write, apply, isCurrent, progress }) {
  const totals = { processed: 0, updated: 0, skipped: 0, failed: 0, firstError: '', stopped: false };
  for (let offset = 0; offset < paths.length; offset += 64) {
    if (!isCurrent()) { totals.stopped = true; break; }
    const batch = paths.slice(offset, offset + 64);
    const result = await write(batch);
    apply(result.captions);
    totals.processed += batch.length;
    totals.updated += Object.keys(result.captions).length;
    totals.skipped += result.skipped;
    totals.failed += result.errors.length;
    totals.firstError ||= result.errors[0] || '';
    progress(totals);
    // Give input and painting a turn between batches, with only one IPC in flight.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return totals;
}
