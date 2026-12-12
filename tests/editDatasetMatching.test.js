import test from 'node:test';
import assert from 'node:assert/strict';
import {
  stemOfFilename,
  buildEditDatasetTriplets,
} from '../src/js/editDatasetMatching.js';

function img(folder, filename, size = 100) {
  return {
    index: 0,
    filename,
    path: `${folder}/${filename}`,
    size_bytes: size,
  };
}

test('stemOfFilename strips only the final extension', () => {
  assert.equal(stemOfFilename('001.png'), '001');
  assert.equal(stemOfFilename('057.final.webp'), '057.final');
  assert.equal(stemOfFilename('noext'), 'noext');
});

test('matches ai-toolkit triplets by stem across different extensions in natural order', () => {
  const result = buildEditDatasetTriplets({
    control1: [img('c1', '010.png'), img('c1', '001.jpg'), img('c1', '002.webp')],
    control2: [img('c2', '002.png'), img('c2', '010.jpg'), img('c2', '001.png')],
    target: [img('t', '001.webp'), img('t', '002.jpg'), img('t', '010.png')],
  });

  assert.equal(result.triplets.length, 3);
  assert.deepEqual(
    result.triplets.map((t) => t.key),
    ['001', '002', '010'],
  );
  assert.equal(result.stats.complete, 3);
  assert.equal(result.stats.incomplete, 0);
  assert.equal(result.flatEntries.length, 9);
  assert.equal(result.triplets[0].slots.control1.filename, '001.jpg');
  assert.equal(result.triplets[0].slots.control2.filename, '001.png');
  assert.equal(result.triplets[0].slots.target.filename, '001.webp');
});

test('does not skip missing images and flags the missing slot for warning display', () => {
  const result = buildEditDatasetTriplets({
    control1: [img('c1', '001.png'), img('c1', '057.png')],
    control2: [img('c2', '001.png')],
    target: [img('t', '001.png'), img('t', '057.png')],
  });

  assert.equal(result.triplets.length, 2);
  const t057 = result.triplets[1];
  assert.equal(t057.key, '057');
  assert.equal(t057.complete, false);
  assert.deepEqual(t057.missingSlots, ['control2']);
  assert.equal(t057.slots.control1.filename, '057.png');
  assert.equal(t057.slots.control2, null);
  assert.equal(t057.slots.target.filename, '057.png');
  assert.equal(result.stats.complete, 1);
  assert.equal(result.stats.incomplete, 1);
  assert.equal(result.stats.missingSlotCount, 1);
  assert.equal(result.flatEntries.length, 5);
});

test('supports Fizgig _1 suffixes via explicit slot suffix AND automatic fallback', () => {
  const autoResult = buildEditDatasetTriplets({
    control1: [img('c1', '001.png'), img('c1', '002.png')],
    control2: [img('c2', '001_1.png'), img('c2', '002_1.png')],
    target: [img('t', '001.png'), img('t', '002.png')],
  });

  assert.equal(autoResult.triplets.length, 2);
  assert.equal(autoResult.stats.complete, 2);
  assert.equal(autoResult.triplets[0].slots.control2.filename, '001_1.png');
  assert.equal(autoResult.triplets[1].slots.control2.filename, '002_1.png');

  const explicitResult = buildEditDatasetTriplets(
    {
      control1: [img('c1', '001_ctrl.png')],
      control2: [img('c2', '001_ref.png')],
      target: [img('t', '001.png')],
    },
    { control1: '_ctrl', control2: '_ref', target: '' },
  );

  assert.equal(explicitResult.triplets.length, 1);
  assert.equal(explicitResult.stats.complete, 1);
  assert.equal(explicitResult.triplets[0].key, '001');
});

test('does not collide when all three folders genuinely contain both 001 and 001_1', () => {
  const result = buildEditDatasetTriplets({
    control1: [img('c1', '001.png'), img('c1', '001_1.png')],
    control2: [img('c2', '001.png'), img('c2', '001_1.png')],
    target: [img('t', '001.png'), img('t', '001_1.png')],
  });

  assert.equal(result.triplets.length, 2);
  assert.deepEqual(
    result.triplets.map((t) => t.key),
    ['001', '001_1'],
  );
  assert.equal(result.stats.complete, 2);
});
