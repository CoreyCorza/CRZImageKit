// Shared "active caption search term" used to highlight matches inside the grid
// caption boxes. The Captions side-panel tab sets it; the grid subscribes and
// re-paints its caption highlight backdrops.

let state = { term: '', caseSensitive: false, wholeWord: false };
const listeners = new Set();

export function getCaptionHighlight() {
  return state;
}

export function setCaptionHighlight(term, opts = {}) {
  const next = {
    term: term || '',
    caseSensitive: !!opts.caseSensitive,
    wholeWord: !!opts.wholeWord,
  };
  if (
    next.term === state.term &&
    next.caseSensitive === state.caseSensitive &&
    next.wholeWord === state.wholeWord
  ) {
    return; // no change — skip the repaint
  }
  state = next;
  for (const fn of listeners) fn();
}

export function onCaptionHighlightChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Fresh global regex for the active term, or null when there is none. */
export function buildCaptionHighlightRegex() {
  if (!state.term) return null;
  let pattern = escapeRegExp(state.term);
  if (state.wholeWord) pattern = `\\b${pattern}\\b`;
  try {
    return new RegExp(pattern, state.caseSensitive ? 'g' : 'gi');
  } catch {
    return null;
  }
}
