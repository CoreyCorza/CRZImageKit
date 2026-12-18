export function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildCaptionMatcher(term, { caseSensitive = false, wholeWord = false } = {}) {
  if (!term) return null;
  let pattern = escapeRegExp(term);
  if (wholeWord) pattern = `\\b${pattern}\\b`;
  try {
    return new RegExp(pattern, caseSensitive ? 'g' : 'gi');
  } catch {
    return null;
  }
}

export function countCaptionMatches(text, term, opts = {}) {
  if (!text || !term) return 0;
  const matcher = buildCaptionMatcher(term, opts);
  if (!matcher) return 0;
  const found = text.match(matcher);
  return found ? found.length : 0;
}

/**
 * Return all entries whose caption does NOT contain `term` (blank captions count as missing).
 */
export function findMissingCaptionItems(entries, getCaption, term, opts = {}) {
  if (!term || !Array.isArray(entries)) return [];
  const missing = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry?.path) continue;
    const caption = getCaption(entry.path) || '';
    if (countCaptionMatches(caption, term, opts) === 0) {
      missing.push({ index: i, path: entry.path, filename: entry.filename || entry.path });
    }
  }
  return missing;
}

/**
 * Parse newline-separated replacement alternatives (single line = single alternative).
 */
export function parseAlternatives(rawText) {
  if (rawText == null) return [];
  return String(rawText)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Plan random replacement of `percent`% of matching captions using one or more alternatives.
 * Multiple alternatives are balanced evenly across the randomly selected subset.
 */
export function planVaryReplacements(
  entries,
  getCaption,
  {
    target,
    alternatives,
    percent,
    caseSensitive = false,
    wholeWord = false,
    rng = Math.random,
  },
) {
  const opts = { caseSensitive, wholeWord };
  const alts = Array.isArray(alternatives)
    ? alternatives.filter((a) => typeof a === 'string' && a.length > 0)
    : parseAlternatives(alternatives);

  if (!target || !alts.length || !Array.isArray(entries)) {
    return { totalMatching: 0, plannedCount: 0, updates: [] };
  }

  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  const matching = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry?.path) continue;
    const caption = getCaption(entry.path) || '';
    if (!caption) continue;
    if (countCaptionMatches(caption, target, opts) > 0) {
      matching.push({ index: i, path: entry.path, caption });
    }
  }

  if (matching.length === 0 || pct <= 0) {
    return { totalMatching: matching.length, plannedCount: 0, updates: [] };
  }

  const count = pct >= 100
    ? matching.length
    : Math.max(1, Math.min(matching.length, Math.round((matching.length * pct) / 100)));

  const shuffled = shuffleInPlace([...matching], rng);
  const chosen = shuffled.slice(0, count);
  const altOrder = shuffleInPlace([...alts], rng);

  const updates = [];
  for (let k = 0; k < chosen.length; k += 1) {
    const item = chosen[k];
    const alt = altOrder[k % altOrder.length];
    const matcher = buildCaptionMatcher(target, opts);
    if (!matcher) continue;
    // Use function replacer so literal `$` in alt is never treated as regex backreference
    const next = item.caption.replace(matcher, () => alt);
    if (next !== item.caption) {
      updates.push({ index: item.index, path: item.path, next, replacement: alt });
    }
  }

  return {
    totalMatching: matching.length,
    plannedCount: count,
    updates,
  };
}
