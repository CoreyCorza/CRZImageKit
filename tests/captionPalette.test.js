import test from 'node:test';
import assert from 'node:assert/strict';
import { readPhrases, readPhraseLists, phraseToSave, reorderPhrase, captureCaption, captureCaptionStart, insertCaptionPhrase } from '../src/js/captionPalette.js';

function editor(value, start, end = start) {
  return {
    value, selectionStart: start, selectionEnd: end, selectionDirection: 'forward',
    dataset: { captionPath: 'folder/image.jpg' }, isConnected: true,
    getClientRects: () => [{}], focus() { this.focused = true; },
    setRangeText(text, from, to, mode) {
      assert.equal(mode, 'end');
      this.value = this.value.slice(0, from) + text + this.value.slice(to);
      this.selectionStart = this.selectionEnd = from + text.length;
    },
    dispatchEvent(event) { this.lastEvent = event; },
  };
}

test('inserts at the saved cursor and sends the input event used by autosave', () => {
  const input = editor('a  portrait', 2);
  const snapshot = captureCaption(input);
  input.selectionStart = input.selectionEnd = 0; // focus moves to the palette
  assert.equal(insertCaptionPhrase(snapshot, 'colorful'), true);
  assert.equal(input.value, 'a colorful portrait');
  assert.equal(input.selectionStart, 10);
  assert.equal(input.focused, true);
  assert.equal(input.lastEvent.type, 'input');
  assert.equal(input.lastEvent.bubbles, true);
});

test('replaces selected caption text, preserving literal special characters', () => {
  const input = editor('a red portrait', 2, 5);
  insertCaptionPhrase(captureCaption(input), '<blue> $&');
  assert.equal(input.value, 'a <blue> $& portrait');
});

test('inserts into an empty caption and at either end', () => {
  for (const [value, cursor, expected] of [['', 0, 'word'], ['caption', 0, 'wordcaption'], ['caption', 7, 'captionword']]) {
    const input = editor(value, cursor);
    assert.equal(insertCaptionPhrase(captureCaption(input), 'word'), true);
    assert.equal(input.value, expected);
  }
});

test('successive phrase clicks can continue from the updated cursor', () => {
  const input = editor('portrait', 0);
  let target = captureCaption(input);
  assert.equal(insertCaptionPhrase(target, 'red, '), true);
  target = captureCaption(input);
  assert.equal(insertCaptionPhrase(target, 'detailed, '), true);
  assert.equal(input.value, 'red, detailed, portrait');
});

test('new images prefix sequentially until the user chooses an exact cursor', () => {
  const input = editor('existing caption', 16);
  let target = captureCaptionStart(input);
  insertCaptionPhrase(target, 'main, ');
  target = captureCaption(input);
  insertCaptionPhrase(target, 'detail, ');
  assert.equal(input.value, 'main, detail, existing caption');

  input.selectionStart = input.selectionEnd = input.value.indexOf('caption');
  target = captureCaption(input);
  insertCaptionPhrase(target, 'specific, ');
  assert.equal(input.value, 'main, detail, existing specific, caption');
});

test('the default prefix snapshot ignores a browser cursor left at the end', () => {
  const input = editor('caption loaded after scrolling', 30);
  const target = captureCaptionStart(input);
  // A delayed browser selection change does not mutate the saved snapshot.
  input.selectionStart = input.selectionEnd = input.value.length;
  insertCaptionPhrase(target, 'prefix, ');
  assert.equal(input.value, 'prefix, caption loaded after scrolling');
});

test('never inserts into a detached, hidden, changed or rebound caption', () => {
  for (const change of [
    (input) => { input.isConnected = false; },
    (input) => { input.getClientRects = () => []; },
    (input) => { input.dataset.captionPath = 'different.jpg'; },
    (input) => { input.value = 'edited elsewhere'; },
    (input) => { input.readOnly = true; },
  ]) {
    const input = editor('caption', 2);
    const snapshot = captureCaption(input);
    change(input);
    assert.equal(insertCaptionPhrase(snapshot, 'phrase'), false);
    assert.equal(input.lastEvent, undefined);
  }
});

test('saved phrases survive loading; malformed storage is handled safely', () => {
  assert.deepEqual(readPhrases({ getItem: () => '["portrait","portrait",null,42,"","landscape"]' }), ['portrait', 'landscape']);
  assert.deepEqual(readPhrases({ getItem: () => 'broken JSON' }), []);
  assert.deepEqual(readPhrases({ getItem: () => '{"unexpected":true}' }), []);
  assert.deepEqual(readPhrases({ getItem: () => { throw new Error('storage unavailable'); } }), []);
});

test('migrates the original phrase list into Main and persists two independent columns', () => {
  assert.deepEqual(
    readPhraseLists({ getItem: () => '["first","second"]' }),
    { main: ['first', 'second'], sub: [] }
  );
  assert.deepEqual(
    readPhraseLists({ getItem: () => '{"main":["primary"],"sub":["detail","detail"]}' }),
    { main: ['primary'], sub: ['detail'] }
  );
});

test('saving and inserting a phrase preserves its trailing whitespace exactly', () => {
  const phrase = phraseToSave('reverse cowgirl, ');
  assert.equal(phrase, 'reverse cowgirl, ');
  const input = editor('portrait', 0);
  assert.equal(insertCaptionPhrase(captureCaption(input), phrase), true);
  assert.equal(input.value, 'reverse cowgirl, portrait');
  assert.equal(phraseToSave('  \n '), null);
});

test('reorders phrases before or after a drop target without changing their text', () => {
  const phrases = ['first', 'reverse cowgirl, ', 'third', 'fourth'];
  assert.deepEqual(
    reorderPhrase(phrases, 'fourth', 'reverse cowgirl, ', false),
    ['first', 'fourth', 'reverse cowgirl, ', 'third']
  );
  assert.deepEqual(
    reorderPhrase(phrases, 'first', 'third', true),
    ['reverse cowgirl, ', 'third', 'first', 'fourth']
  );
  assert.equal(reorderPhrase(phrases, 'first', 'first', false), phrases);
});
