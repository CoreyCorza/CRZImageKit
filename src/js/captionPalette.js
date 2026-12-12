const STORAGE_KEY = 'crz-imagekit-caption-phrases-v1';
const EDITORS = '.thumb-caption-input, #image-viewer-caption';

function cleanPhraseList(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter((phrase) => typeof phrase === 'string' && phrase.trim()))]
    : [];
}

export function readPhraseLists(storage) {
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY) || '[]');
    // Migrate the original single list into the left-hand Main column.
    if (Array.isArray(saved)) return { main: cleanPhraseList(saved), sub: [] };
    return { main: cleanPhraseList(saved?.main), sub: cleanPhraseList(saved?.sub) };
  } catch { return { main: [], sub: [] }; }
}

export function readPhrases(storage) {
  return readPhraseLists(storage).main;
}

export function phraseToSave(value) {
  const phrase = String(value ?? '');
  return phrase.trim() ? phrase : null;
}

export function reorderPhrase(phrases, moved, target, after) {
  if (moved === target || !phrases.includes(moved) || !phrases.includes(target)) return phrases;
  const next = phrases.filter((phrase) => phrase !== moved);
  const targetIndex = next.indexOf(target);
  next.splice(targetIndex + (after ? 1 : 0), 0, moved);
  return next;
}

export function captureCaption(editor) {
  return {
    editor, path: editor.dataset.captionPath, value: editor.value,
    start: editor.selectionStart, end: editor.selectionEnd,
    direction: editor.selectionDirection,
  };
}

export function captureCaptionStart(editor) {
  return {
    ...captureCaption(editor),
    start: 0,
    end: 0,
    direction: 'forward',
  };
}

export function canInsert(snapshot) {
  const editor = snapshot?.editor;
  return !!(editor?.isConnected && editor.getClientRects().length && !editor.disabled
    && !editor.readOnly && snapshot.path && editor.dataset.captionPath === snapshot.path
    && editor.value === snapshot.value);
}

export function insertCaptionPhrase(snapshot, phrase) {
  if (!canInsert(snapshot)) return false;
  const editor = snapshot.editor;
  editor.focus({ preventScroll: true });
  editor.setRangeText(phrase, snapshot.start, snapshot.end, 'end');
  // Use the existing editor's autosave and highlighting handlers.
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

export function initCaptionPalette(initialPinnedPreview = false) {
  let pinInPreview = !!initialPinnedPreview;
  let phraseLists = readPhraseLists(localStorage);
  let lastCaption = null;
  let target = null;
  let previousFocus = null;
  let phraseDrag = null;
  let suppressInsertClick = false;
  let mouse = { x: window.innerWidth / 2, y: window.innerHeight / 3 };
  const dialog = document.createElement('dialog');
  dialog.className = 'caption-palette';
  dialog.setAttribute('aria-label', 'Caption phrases');
  dialog.innerHTML = `
    <div class="caption-palette__heading">
      <button type="button" class="caption-palette__clear">Clear all</button>
    </div>
    <form class="caption-palette__form">
      <input aria-label="Find or add a caption phrase" autocomplete="off" spellcheck="true">
      <div class="caption-palette__add-row">
        <button type="submit" class="caption-palette__add" data-list="main">Add Main</button>
        <button type="submit" class="caption-palette__add" data-list="sub">Add Sub</button>
      </div>
    </form>
    <div class="caption-palette__columns">
      <div class="caption-palette__list" data-list="main" aria-label="Main caption phrases"></div>
      <div class="caption-palette__list" data-list="sub" aria-label="Sub caption phrases"></div>
    </div>
  `;
  document.body.appendChild(dialog);
  const input = dialog.querySelector('input');
  const lists = {
    main: dialog.querySelector('.caption-palette__list[data-list="main"]'),
    sub: dialog.querySelector('.caption-palette__list[data-list="sub"]'),
  };
  const clearButton = dialog.querySelector('.caption-palette__clear');

  function isPinned() {
    return dialog.classList.contains('is-pinned');
  }

  function save(next) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      phraseLists = next;
      return true;
    } catch { return false; }
  }

  function close(restoreFocus = true) {
    const viewer = document.getElementById('image-viewer');
    dialog.classList.remove('is-pinned');
    viewer?.classList.remove('palette-pinned');
    dialog.close();
    if (!restoreFocus) return;
    if (canInsert(target)) {
      target.editor.focus({ preventScroll: true });
      target.editor.setSelectionRange(target.start, target.end, target.direction);
    } else if (previousFocus?.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }

  function render() {
    lists.main.replaceChildren();
    lists.sub.replaceChildren();
    clearButton.disabled = phraseLists.main.length + phraseLists.sub.length === 0;
    const query = input.value.trim().toLocaleLowerCase();
    for (const listName of ['main', 'sub']) {
      const list = lists[listName];
      const matches = phraseLists[listName].filter((phrase) => phrase.toLocaleLowerCase().includes(query));
      for (const phrase of matches) {
      const row = document.createElement('div');
      row.className = 'caption-palette__row';
      row._phrase = phrase;
      row._listName = listName;
      const insert = document.createElement('button');
      insert.type = 'button';
      insert.className = 'caption-palette__phrase';
      insert.textContent = phrase;
      insert.addEventListener('click', () => {
        if (suppressInsertClick) return;
        if (!canInsert(target)) return;
        insertCaptionPhrase(target, phrase);
        lastCaption = captureCaption(target.editor);
        target = lastCaption;
      });
      insert.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        phraseDrag = {
          pointerId: event.pointerId,
          phrase,
          listName,
          row,
          startX: event.clientX,
          startY: event.clientY,
          active: false,
          destination: null,
          after: false,
        };
        insert.setPointerCapture(event.pointerId);
      });
      insert.addEventListener('pointermove', (event) => {
        const drag = phraseDrag;
        if (!drag || drag.pointerId !== event.pointerId) return;
        if (!drag.active && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 4) {
          drag.active = true;
          suppressInsertClick = true;
          drag.row.classList.add('is-dragging');
        }
        if (!drag.active) return;
        event.preventDefault();
        for (const item of dialog.querySelectorAll('.caption-palette__row')) {
          item.classList.remove('drop-before', 'drop-after');
        }
        const hoverRow = document.elementFromPoint(event.clientX, event.clientY)?.closest('.caption-palette__row');
        if (!hoverRow || hoverRow._listName !== drag.listName || hoverRow === drag.row) {
          drag.destination = null;
          return;
        }
        drag.destination = hoverRow._phrase;
        drag.after = event.clientY >= hoverRow.getBoundingClientRect().top + hoverRow.offsetHeight / 2;
        hoverRow.classList.add(drag.after ? 'drop-after' : 'drop-before');
      });
      const finishDrag = (event) => {
        const drag = phraseDrag;
        if (!drag || drag.pointerId !== event.pointerId) return;
        phraseDrag = null;
        for (const item of dialog.querySelectorAll('.caption-palette__row')) {
          item.classList.remove('is-dragging', 'drop-before', 'drop-after');
        }
        if (drag.active) {
          event.preventDefault();
          event.stopPropagation();
          if (drag.destination) {
            save({
              ...phraseLists,
              [drag.listName]: reorderPhrase(
                phraseLists[drag.listName], drag.phrase, drag.destination, drag.after
              ),
            });
            render();
          }
        }
        setTimeout(() => { suppressInsertClick = false; }, 0);
      };
      insert.addEventListener('pointerup', finishDrag);
      insert.addEventListener('pointercancel', finishDrag);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'caption-palette__remove';
      remove.textContent = '\u00d7';
      remove.setAttribute('aria-label', `Remove phrase: ${phrase}`);
      remove.addEventListener('click', () => {
        if (save({
          ...phraseLists,
          [listName]: phraseLists[listName].filter((item) => item !== phrase),
        })) {
          render();
          input.focus();
        }
      });
      row.append(insert, remove);
      list.appendChild(row);
      }
    }
  }

  function open() {
    previousFocus = document.activeElement;
    if (previousFocus?.matches(EDITORS)) lastCaption = captureCaption(previousFocus);
    target = canInsert(lastCaption) ? lastCaption : null;
    input.value = '';
    render();
    if (!dialog.open) dialog.show();
    position();
    input.focus();
  }

  function openPinned() {
    const viewer = document.getElementById('image-viewer');
    const editor = document.getElementById('image-viewer-caption');
    if (!pinInPreview || !viewer || viewer.hasAttribute('hidden') || !editor) return;
    if (viewer.classList.contains('image-viewer--triplet')) {
      if (isPinned()) close(false);
      return;
    }
    previousFocus = document.activeElement;
    editor.setSelectionRange(0, 0);
    lastCaption = captureCaptionStart(editor);
    target = lastCaption;
    input.value = '';
    dialog.classList.add('is-pinned');
    viewer.classList.add('palette-pinned');
    render();
    if (!dialog.open) dialog.show();
    position();
    requestAnimationFrame(position);
  }

  function position() {
    const gap = 8;
    if (isPinned()) {
      dialog.style.left = '';
      dialog.style.top = '';
      dialog.style.maxHeight = '';
      return;
    }
    dialog.style.maxHeight = '';
    dialog.style.left = `${Math.max(gap, Math.min(mouse.x, window.innerWidth - dialog.offsetWidth - gap))}px`;
    dialog.style.top = `${Math.max(gap, Math.min(mouse.y, window.innerHeight - dialog.offsetHeight - gap))}px`;
  }

  // Only real editing gestures may override the default prefix position.
  // Browser-generated focus/selection events after loading a new value can
  // otherwise move the stored insertion point back to the caption's end.
  for (const name of ['keyup', 'pointerup', 'input']) {
    document.addEventListener(name, (event) => {
      const isUserEdit = name !== 'input' || event.isTrusted;
      if (isUserEdit && (!dialog.open || isPinned()) && event.target?.matches?.(EDITORS)) {
        lastCaption = captureCaption(event.target);
        if (isPinned()) target = lastCaption;
      }
    }, true);
  }
  window.addEventListener('image-viewer-opened', openPinned);
  window.addEventListener('image-viewer-caption-changed', () => {
    if (!isPinned()) return;
    const editor = document.getElementById('image-viewer-caption');
    // A newly viewed image defaults to prefix insertion. Clicking or moving
    // the cursor in the caption editor replaces this with the exact range.
    if (editor) {
      editor.setSelectionRange(0, 0);
      target = lastCaption = captureCaptionStart(editor);
    }
    position();
  });
  window.addEventListener('image-viewer-closed', () => {
    if (isPinned()) close(false);
  });
  window.addEventListener('preview-palette-setting-changed', (event) => {
    pinInPreview = !!event.detail?.enabled;
    if (pinInPreview) openPinned();
    else if (isPinned()) close(false);
  });
  clearButton.addEventListener('click', () => {
    if (!phraseLists.main.length && !phraseLists.sub.length) return;
    if (save({ main: [], sub: [] })) {
      input.value = '';
      render();
      input.focus();
    }
  });
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  input.addEventListener('input', render);
  window.addEventListener('pointermove', (event) => {
    if (!dialog.open) mouse = { x: event.clientX, y: event.clientY };
  }, { passive: true });
  let swallowedOutsidePointer = null;
  window.addEventListener('pointerdown', (event) => {
    if (!dialog.open || isPinned() || dialog.contains(event.target)) return;
    // This first outside gesture only dismisses the palette. Intercept it at
    // window capture so controls beneath it never receive any part of the click.
    swallowedOutsidePointer = event.pointerId;
    close(false);
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  window.addEventListener('pointerup', (event) => {
    if (event.pointerId !== swallowedOutsidePointer) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    setTimeout(() => { swallowedOutsidePointer = null; }, 0);
  }, true);
  window.addEventListener('pointercancel', (event) => {
    if (event.pointerId === swallowedOutsidePointer) swallowedOutsidePointer = null;
  }, true);
  window.addEventListener('click', (event) => {
    if (swallowedOutsidePointer == null) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    swallowedOutsidePointer = null;
  }, true);
  new ResizeObserver(() => { if (dialog.open) position(); }).observe(dialog);
  window.addEventListener('resize', () => { if (dialog.open) position(); });
  dialog.querySelector('form').addEventListener('submit', (event) => {
    event.preventDefault();
    const phrase = phraseToSave(input.value);
    const listName = event.submitter?.dataset.list === 'sub' ? 'sub' : 'main';
    if (!phrase || phraseLists[listName].includes(phrase)) return;
    if (!save({ ...phraseLists, [listName]: [...phraseLists[listName], phrase] })) return;
    input.value = '';
    render();
    input.focus();
  });
  // Capture at window level, before the viewer's document-level shortcuts.
  window.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.code === 'Space') {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) {
        if (isPinned()) input.focus();
        else if (dialog.open) close();
        else open();
      }
      return;
    }
    if (!dialog.open) return;
    if (isPinned() && !dialog.contains(event.target)) return;
    if (isPinned() && event.target !== input &&
        event.key !== 'Escape' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (isPinned() && canInsert(target)) target.editor.focus({ preventScroll: true });
      else close();
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const buttons = [...dialog.querySelectorAll('.caption-palette__phrase:not(:disabled)')];
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement);
      const next = index < 0 ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1)
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
    }
  }, true);
  window.addEventListener('wheel', (event) => {
    if (!dialog.open) return;
    const viewer = document.getElementById('image-viewer');
    const viewerOpen = viewer && !viewer.hasAttribute('hidden');
    if (!viewerOpen) {
      event.stopPropagation();
      return;
    }

    if (!isPinned()) close(false);
    // A wheel performed over the popup is outside the viewer's event path, so
    // relay it to the viewer after closing. Wheels already over the viewer can
    // continue naturally to its existing navigation handler.
    if (!viewer.contains(event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      viewer.dispatchEvent(new WheelEvent('wheel', {
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        bubbles: true,
        cancelable: true,
      }));
    }
  }, { capture: true, passive: false });
}
