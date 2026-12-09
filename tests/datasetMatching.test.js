import test from 'node:test';
import assert from 'node:assert/strict';
import { matchDataset, datasetRole } from '../src/js/datasetMatching.js';

const image = (filename, folder) => ({ filename, path: `${folder}/${filename}` });

test('triplets match by stem across extensions, independent of folder order', () => {
  const rows = matchDataset([
    [image('10.jpg', 'c1'), image('2.png', 'c1')],
    [image('2.webp', 'c2'), image('10.png', 'c2')],
    [image('10.jpg', 't'), image('2.jpg', 't')],
  ], { 't/2.jpg': 'Edit two', 't/10.jpg': 'Edit ten', 'c1/2.png': 'Wrong caption' });
  assert.deepEqual(rows.map(row => row.stem), ['2', '10']);
  assert.equal(rows[0].caption, 'Edit two');
  assert.deepEqual(rows.map(row => row.issues), [[], []]);
});

test('missing files remain visible and never shift the next pairing', () => {
  const rows = matchDataset([[image('1.jpg', 'c'), image('3.jpg', 'c')], [image('2.jpg', 't'), image('3.png', 't')]], { 't/3.png': 'Correct' });
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].issues, ['Missing Target']);
  assert.deepEqual(rows[1].issues, ['Missing Control 1', 'Missing target .txt']);
  assert.equal(rows[2].caption, 'Correct');
});

test('ambiguous targets, blank and unreadable captions are reported', () => {
  const rows = matchDataset([[], [image('A.jpg', 't'), image('a.png', 't'), image('b.png', 't'), image('c.png', 't')]], { 't/b.png': ' \n' }, { 't/c.png': 'Access denied' });
  assert.ok(rows[0].issues.includes('Duplicate stem in Target'));
  assert.equal(rows[0].caption, undefined);
  assert.ok(rows[1].issues.includes('Empty target .txt'));
  assert.ok(rows[2].issues.some(issue => issue.includes('Access denied')));
  assert.equal(datasetRole(1, 2), 'Target');
  assert.equal(datasetRole(1, 3), 'Control 2');
});
