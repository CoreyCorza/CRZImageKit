import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameWithAffixes } from '../src/js/filenameAffixes.js';

function filesystem(paths, failAt = '') {
  const files = new Set(paths);
  return {
    files,
    exists: async (path) => files.has(path),
    rename: async (from, to) => {
      if (to === failAt) throw new Error('Simulated I/O failure');
      assert.ok(files.has(from));
      assert.ok(!files.has(to));
      files.delete(from);
      files.add(to);
    },
  };
}

test('prefix and suffix preserve extensions, dotted stems, and caption pairs', async () => {
  const fs = filesystem(['C:/images/a.b.JPG', 'C:/images/a.b.txt']);
  await renameWithAffixes(['C:/images/a.b.JPG'], 'pre_', '_post', fs);
  assert.deepEqual([...fs.files].sort(), ['C:/images/pre_a.b_post.JPG', 'C:/images/pre_a.b_post.txt']);
});

test('only supplied image paths are affected', async () => {
  const fs = filesystem(['/a.png', '/b.png']);
  await renameWithAffixes(['/b.png'], '', '_new', fs);
  assert.deepEqual([...fs.files].sort(), ['/a.png', '/b_new.png']);
});

test('all supplied images are renamed with a prefix alone', async () => {
  const fs = filesystem(['/a.png', '/b.jpg']);
  const result = await renameWithAffixes([...fs.files], 'pre_', '', fs);
  assert.equal(result.size, 2);
  assert.deepEqual([...fs.files].sort(), ['/pre_a.png', '/pre_b.jpg']);
});

test('removal strips matching prefix and suffix from images and caption pairs', async () => {
  const fs = filesystem(['/pre_a.b_post.JPG', '/pre_a.b_post.txt', '/other.png']);
  const result = await renameWithAffixes(['/pre_a.b_post.JPG', '/other.png'], 'pre_', '_post', fs,
    () => {}, () => false, 'remove');
  assert.equal(result.size, 1);
  assert.deepEqual([...fs.files].sort(), ['/a.b.JPG', '/a.b.txt', '/other.png']);
});

test('removal handles prefix or suffix alone and skips names without a match', async () => {
  const fs = filesystem(['/pre_a.png', '/b_post.jpg', '/plain.png']);
  await renameWithAffixes(['/pre_a.png', '/plain.png'], 'pre_', '', fs, () => {}, () => false, 'remove');
  await renameWithAffixes(['/b_post.jpg', '/plain.png'], '', '_post', fs, () => {}, () => false, 'remove');
  assert.deepEqual([...fs.files].sort(), ['/a.png', '/b.jpg', '/plain.png']);
});

test('removal rejects empty stems and destination collisions before renaming', async () => {
  for (const [paths, prefix, suffix, message] of [
    [['/pre.png'], 'pre', '', /empty filename/],
    [['/pre_a.png', '/a.png'], 'pre_', '', /already exists/],
  ]) {
    const fs = filesystem(paths);
    await assert.rejects(renameWithAffixes([paths[0]], prefix, suffix, fs,
      () => {}, () => false, 'remove'), message);
    assert.deepEqual([...fs.files], paths);
  }
});

test('image and caption collisions prevent the entire batch', async () => {
  for (const conflict of ['/pre_b.png', '/pre_b.txt']) {
    const original = ['/a.png', '/b.png', '/b.txt', conflict];
    const fs = filesystem(original);
    await assert.rejects(renameWithAffixes(['/a.png', '/b.png'], 'pre_', '', fs), /already exists/);
    assert.deepEqual([...fs.files], original);
  }
});

test('empty or invalid affixes are rejected', async () => {
  for (const [prefix, suffix] of [['', ''], ['../', ''], ['', ':bad']]) {
    await assert.rejects(renameWithAffixes(['/a.png'], prefix, suffix, filesystem(['/a.png'])));
  }
});

test('I/O failures restore previously renamed images and captions', async () => {
  const original = ['/a.png', '/a.txt', '/b.png'];
  const fs = filesystem(original, '/pre_b.png');
  await assert.rejects(renameWithAffixes(['/a.png', '/b.png'], 'pre_', '', fs), /I\/O failure/);
  assert.deepEqual([...fs.files].sort(), original.sort());
});

test('cancellation restores completed moves', async () => {
  const original = ['/a.png', '/b.png'];
  const fs = filesystem(original);
  let cancelled = false;
  await assert.rejects(renameWithAffixes(original, 'pre_', '', fs,
    () => { cancelled = true; }, () => cancelled), /Cancelled/);
  assert.deepEqual([...fs.files].sort(), original);
});
