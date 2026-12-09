// Cache the path lookup so large folders remain O(n), including after deletions.
let indexedEntries;
let indexedLength = -1;
let indicesByPath;

export function resolveThumbnailIndex(payload, scanId, entries) {
  if (payload.scan_id !== scanId || !payload.source_path) return -1;
  if (indexedEntries !== entries || indexedLength !== entries.length) {
    indexedEntries = entries;
    indexedLength = entries.length;
    indicesByPath = new Map(entries.map((entry, index) => [entry.path, index]));
  }
  return indicesByPath.get(payload.source_path) ?? -1;
}
