import { interactionMode, selectedIndices, gridContainer } from './state.js';
import { visibleCells, syncCellSelectStyle } from './grid.js';

const DRAG_PX = 5;

let pointerDown = false;
let hasDragged = false;
let dragSubtractMode = false;
let startX = 0;
let startY = 0;
let clickCandidateIndex = null;
let lastClickedIndex = null;

function cellFromClientPoint(x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    if (el.classList?.contains('thumb-cell')) return el;
  }
  return null;
}

function toggleIndex(index) {
  if (selectedIndices.has(index)) selectedIndices.delete(index);
  else selectedIndices.add(index);
  const cell = visibleCells.get(index);
  if (cell) syncCellSelectStyle(cell);
}

function addIndex(index) {
  if (selectedIndices.has(index)) return;
  selectedIndices.add(index);
  const cell = visibleCells.get(index);
  if (cell) syncCellSelectStyle(cell);
}

function removeIndex(index) {
  if (!selectedIndices.has(index)) return;
  selectedIndices.delete(index);
  const cell = visibleCells.get(index);
  if (cell) syncCellSelectStyle(cell);
}

function onDocMouseMove(e) {
  if (!pointerDown) return;
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;
  if (dx * dx + dy * dy > DRAG_PX * DRAG_PX) {
    if (!hasDragged) {
      hasDragged = true;
      if (clickCandidateIndex !== null) {
        if (dragSubtractMode) {
          removeIndex(clickCandidateIndex);
        } else {
          addIndex(clickCandidateIndex);
        }
      }
    }
    const cell = cellFromClientPoint(e.clientX, e.clientY);
    if (cell) {
      const i = +cell.dataset.index;
      if (!Number.isNaN(i)) {
        if (dragSubtractMode) removeIndex(i);
        else addIndex(i);
      }
    }
  }
}

function selectRange(from, to) {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  for (let i = lo; i <= hi; i++) {
    addIndex(i);
  }
}

function onDocMouseUp(e) {
  if (!pointerDown) return;
  pointerDown = false;
  document.removeEventListener('mousemove', onDocMouseMove, true);
  document.removeEventListener('mouseup', onDocMouseUp, true);
  if (!hasDragged && clickCandidateIndex !== null) {
    if (e.shiftKey && lastClickedIndex !== null) {
      selectRange(lastClickedIndex, clickCandidateIndex);
    } else {
      toggleIndex(clickCandidateIndex);
    }
    lastClickedIndex = clickCandidateIndex;
  }
  clickCandidateIndex = null;
  hasDragged = false;
  dragSubtractMode = false;
}

function onGridMouseDown(e) {
  if (e.button !== 0 || interactionMode !== 'select') return;
  if (e.target.closest('a, button, input, textarea, select, [contenteditable]')) return;

  const cell = cellFromClientPoint(e.clientX, e.clientY);
  clickCandidateIndex = cell ? +cell.dataset.index : null;
  if (clickCandidateIndex !== null && Number.isNaN(clickCandidateIndex)) clickCandidateIndex = null;

  dragSubtractMode = clickCandidateIndex !== null && selectedIndices.has(clickCandidateIndex);

  hasDragged = false;
  pointerDown = true;
  startX = e.clientX;
  startY = e.clientY;
  document.addEventListener('mousemove', onDocMouseMove, true);
  document.addEventListener('mouseup', onDocMouseUp, true);
  e.preventDefault();
}

export function initSelectionInteraction() {
  gridContainer.addEventListener('mousedown', onGridMouseDown, true);
}
