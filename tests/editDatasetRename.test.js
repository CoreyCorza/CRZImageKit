import test from 'node:test';
import assert from 'node:assert/strict';
import { renameEditDatasetTriplets } from '../src/js/editDatasetRename.js';

function createMemFs(initialFiles, failOnRename = null) {
  const files = new Map(Object.entries(initialFiles));
  const norm = (p) => p.replace(/\\/g, '/').toLowerCase();

  function findKey(p) {
    const target = norm(p);
    for (const k of files.keys()) {
      if (norm(k) === target) return k;
    }
    return null;
  }

  return {
    files,
    async exists(p) {
      return findKey(p) !== null;
    },
    async rename(from, to) {
      if (failOnRename && failOnRename(from, to)) {
        throw new Error('simulated I/O failure');
      }
      const fk = findKey(from);
      if (fk === null) throw new Error(`ENOENT: ${from}`);
      if (findKey(to) !== null && norm(from) !== norm(to)) {
        throw new Error(`EEXIST: ${to}`);
      }
      const content = files.get(fk);
      files.delete(fk);
      files.set(to, content);
    },
  };
}

function makeTriplet(key, { c1, c2, t }) {
  return {
    key,
    slots: {
      control1: c1 ? { path: c1 } : null,
      control2: c2 ? { path: c2 } : null,
      target: t ? { path: t } : null,
    },
  };
}

test('renames all three slots and caption sidecars together in lockstep', async () => {
  const fs = createMemFs({
    'c1/alpha.png': 'c1-a',
    'c2/alpha.jpg': 'c2-a',
    't/alpha.webp': 't-a',
    't/alpha.txt': 'caption a',
    'c1/beta.png': 'c1-b',
    'c2/beta.png': 'c2-b',
    't/beta.png': 't-b',
    't/beta.txt': 'caption b',
  });

  const triplets = [
    makeTriplet('alpha', { c1: 'c1/alpha.png', c2: 'c2/alpha.jpg', t: 't/alpha.webp' }),
    makeTriplet('beta', { c1: 'c1/beta.png', c2: 'c2/beta.png', t: 't/beta.png' }),
  ];

  const res = await renameEditDatasetTriplets(triplets, { basename: '', start: 1, padding: 3 }, fs);
  assert.equal(res.tripletsRenamed, 2);
  assert.equal(res.imagesRenamed, 6);
  assert.equal(res.captionsRenamed, 2);
  assert.equal(fs.files.get('c1/001.png'), 'c1-a');
  assert.equal(fs.files.get('c2/001.jpg'), 'c2-a');
  assert.equal(fs.files.get('t/001.webp'), 't-a');
  assert.equal(fs.files.get('t/001.txt'), 'caption a');
  assert.equal(fs.files.get('c1/002.png'), 'c1-b');
  assert.equal(fs.files.get('c2/002.png'), 'c2-b');
  assert.equal(fs.files.get('t/002.png'), 't-b');
  assert.equal(fs.files.get('t/002.txt'), 'caption b');
});

test('missing slot in one triplet NEVER shifts subsequent triplet numbering across folders', async () => {
  const fs = createMemFs({
    'c1/001.png': 'c1-1',
    'c2/001.png': 'c2-1',
    't/001.png': 't-1',
    'c1/057.png': 'c1-57',
    // c2/057 missing!
    't/057.png': 't-57',
    'c1/058.png': 'c1-58',
    'c2/058.png': 'c2-58',
    't/058.png': 't-58',
  });

  const triplets = [
    makeTriplet('001', { c1: 'c1/001.png', c2: 'c2/001.png', t: 't/001.png' }),
    makeTriplet('057', { c1: 'c1/057.png', c2: null, t: 't/057.png' }),
    makeTriplet('058', { c1: 'c1/058.png', c2: 'c2/058.png', t: 't/058.png' }),
  ];

  await renameEditDatasetTriplets(triplets, { basename: '', start: 1, padding: 3 }, fs);
  // Triplet 2 (057) becomes 002 in C1 & Target, stays missing in C2
  assert.equal(fs.files.get('c1/002.png'), 'c1-57');
  assert.equal(fs.files.get('c2/002.png'), undefined);
  assert.equal(fs.files.get('t/002.png'), 't-57');
  // Triplet 3 (058) becomes 003 across ALL THREE folders!
  assert.equal(fs.files.get('c1/003.png'), 'c1-58');
  assert.equal(fs.files.get('c2/003.png'), 'c2-58');
  assert.equal(fs.files.get('t/003.png'), 't-58');
});

test('handles overlapping shift renames (002 -> 001, 003 -> 002) and Fizgig suffixes', async () => {
  const fs = createMemFs({
    'c1/002.png': 'c1-2',
    'c2/002_1.png': 'c2-2',
    't/002.png': 't-2',
    'c1/003.png': 'c1-3',
    'c2/003_1.png': 'c2-3',
    't/003.png': 't-3',
  });

  const triplets = [
    makeTriplet('002', { c1: 'c1/002.png', c2: 'c2/002_1.png', t: 't/002.png' }),
    makeTriplet('003', { c1: 'c1/003.png', c2: 'c2/003_1.png', t: 't/003.png' }),
  ];

  await renameEditDatasetTriplets(
    triplets,
    { basename: '', start: 1, padding: 3, suffixes: { control2: '_1' } },
    fs,
  );
  assert.equal(fs.files.get('c1/001.png'), 'c1-2');
  assert.equal(fs.files.get('c2/001_1.png'), 'c2-2');
  assert.equal(fs.files.get('t/001.png'), 't-2');
  assert.equal(fs.files.get('c1/002.png'), 'c1-3');
  assert.equal(fs.files.get('c2/002_1.png'), 'c2-3');
  assert.equal(fs.files.get('t/002.png'), 't-3');
});

test('aborts before moving any file on external collision and rolls back on I/O failure', async () => {
  const initial = {
    'c1/a.png': 'c1-a',
    'c2/a.png': 'c2-a',
    't/a.png': 't-a',
    'c1/001.png': 'existing-other',
  };
  const fsCollide = createMemFs(initial);
  const triplets = [makeTriplet('a', { c1: 'c1/a.png', c2: 'c2/a.png', t: 't/a.png' })];

  await assert.rejects(
    () => renameEditDatasetTriplets(triplets, { basename: '', start: 1, padding: 3 }, fsCollide),
    /already exists/,
  );
  assert.deepEqual(Object.fromEntries(fsCollide.files), initial);

  const rollbackInit = {
    'c1/a.png': 'c1-a',
    'c2/a.png': 'c2-a',
    't/a.png': 't-a',
  };
  let calls = 0;
  const fsFail = createMemFs(rollbackInit, () => {
    calls += 1;
    return calls === 5; // fail mid-way through phase 2
  });
  await assert.rejects(
    () => renameEditDatasetTriplets(triplets, { basename: '', start: 1, padding: 3 }, fsFail),
    /simulated I\/O failure/,
  );
  assert.deepEqual(Object.fromEntries(fsFail.files), rollbackInit);
});
