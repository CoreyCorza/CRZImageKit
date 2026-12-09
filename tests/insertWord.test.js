import test from 'node:test';
import assert from 'node:assert/strict';
import { insertionPaths, insertInBatches } from '../src/js/insertWord.js';

test('selection limits insertion; only an empty selection means the whole folder', () => {
  const entries = [{ path: 'a' }, { path: 'b' }, { path: 'c' }];
  assert.deepEqual(insertionPaths(entries, new Set([1])), ['b']);
  assert.deepEqual(insertionPaths(entries, new Set()), ['a', 'b', 'c']);
  assert.deepEqual(insertionPaths(entries, new Set([99])), []);
});

test('20,000 captions are saved sequentially in bounded batches', async () => {
  const paths = Array.from({ length: 20000 }, (_, i) => `image-${i}`);
  let pending = 0;
  let applied = 0;
  let calls = 0;
  const result = await insertInBatches({
    paths, isCurrent: () => true, progress: () => {},
    write: async (batch) => {
      assert.equal(++pending, 1);
      assert.ok(batch.length <= 64);
      calls++;
      await Promise.resolve();
      pending--;
      return { captions: Object.fromEntries(batch.map((p) => [p, 'token, portrait'])), skipped: 0, errors: [] };
    },
    apply: (captions) => { applied += Object.keys(captions).length; },
  });
  assert.equal(calls, Math.ceil(20000 / 64));
  assert.equal(applied, 20000);
  assert.equal(result.updated, 20000);
});

test('folder changes stop subsequent writes and failures are counted separately', async () => {
  let current = true;
  let applied;
  const result = await insertInBatches({
    paths: Array.from({ length: 100 }, (_, i) => `${i}`),
    isCurrent: () => current,
    progress: () => {},
    write: async () => {
      current = false;
      return { captions: { '0': 'token, portrait' }, skipped: 62, errors: ['Read-only caption'] };
    },
    apply: (captions) => { applied = captions; },
  });
  assert.deepEqual(applied, { '0': 'token, portrait' });
  assert.equal(result.updated, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.processed, 64);
  assert.equal(result.stopped, true);
});

test('failed IPC does not apply unconfirmed caption changes', async () => {
  await assert.rejects(insertInBatches({
    paths: ['a'], isCurrent: () => true, progress: () => {},
    write: async () => { throw new Error('disk unavailable'); },
    apply: () => assert.fail('must not update state after failed write'),
  }), /disk unavailable/);
});

test('saved batches avoid per-caption cache serialization and retain their original folder', async () => {
  let writes = 0;
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => { writes++; },
    removeItem: () => { writes++; },
  };
  globalThis.document = { getElementById: () => null, querySelector: () => null };
  const state = await import('../src/js/state.js');
  state.setCurrentFolder('original');
  for (let i = 0; i < 10000; i++) {
    state.applySavedCaptionBatch('original', { [`image-${i}`]: 'caption '.repeat(20) });
  }
  assert.equal(writes, 0);
  state.setCurrentFolder('other');
  state.applySavedCaptionBatch('original', { final: 'token, portrait' });
  assert.equal(state.getCaptionForPath('final'), '');
  state.finishSavedCaptionBatches();
  assert.equal(writes, 1);
  state.setCurrentFolder('original');
  assert.equal(state.getCaptionForPath('final'), 'token, portrait');
});
