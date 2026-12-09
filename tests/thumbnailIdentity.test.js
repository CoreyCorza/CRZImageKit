import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveThumbnailIndex } from '../src/js/thumbnailIdentity.js';

test('late thumbnail follows its source after a preceding image is deleted', () => {
  const entries = [{ path: 'a.jpg' }, { path: 'b.jpg' }, { path: 'c.jpg' }];
  const event = { scan_id: 7, index: 2, source_path: 'c.jpg' };
  assert.equal(resolveThumbnailIndex(event, 7, entries), 2);
  entries.splice(0, 1);
  assert.equal(resolveThumbnailIndex(event, 7, entries), 1);
  assert.equal(resolveThumbnailIndex({ ...event, source_path: 'a.jpg' }, 7, entries), -1);
});

test('rejects stale scans and never trusts an index without a matching source', () => {
  const entries = [{ path: 'new.jpg' }];
  assert.equal(resolveThumbnailIndex({ scan_id: 6, index: 0, source_path: 'new.jpg' }, 7, entries), -1);
  assert.equal(resolveThumbnailIndex({ scan_id: 7, index: 0, source_path: 'old.jpg' }, 7, entries), -1);
  assert.equal(resolveThumbnailIndex({ scan_id: 7, index: 0 }, 7, entries), -1);
});

test('large folder events arriving in reverse order resolve to the correct images', () => {
  const entries = Array.from({ length: 20000 }, (_, i) => ({ path: `image-${i}.jpg` }));
  for (let i = entries.length - 1; i >= 0; i--) {
    assert.equal(resolveThumbnailIndex({ scan_id: 8, index: 0, source_path: entries[i].path }, 8, entries), i);
  }
});
