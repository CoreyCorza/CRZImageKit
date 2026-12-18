import test from 'node:test';
import assert from 'node:assert/strict';
import { aspectBucketForDims, computeLiveHealthSummary, scoreTone } from '../src/js/datasetHealthScoring.js';

test('aspectBucketForDims classifies square, landscape, and portrait', () => {
  assert.equal(aspectBucketForDims(1445, 1444), 'square');
  assert.equal(aspectBucketForDims(1920, 1080), 'landscape');
  assert.equal(aspectBucketForDims(735, 1103), 'portrait');
  assert.equal(aspectBucketForDims(0, 100), null);
});

test('cohesive dataset with no flags scores 100 (A)', () => {
  const report = {
    total: 40,
    redundancy: { pairs: [{ pathA: 'a.jpg', pathB: 'b.jpg', similarity: 0.81 }] },
    outliers: { items: [{ path: 'c.jpg', distance: 0.30, zScore: 1.4 }] },
    hotspots: [],
    aspect: { entanglement: { tested: true, detected: false, zScore: -0.4 } },
  };
  const s = computeLiveHealthSummary(report, 0.88, 2.3);
  assert.equal(s.score, 100);
  assert.equal(s.grade, 'A');
  assert.equal(s.redundantPairs.length, 0);
  assert.equal(s.outlierPaths.length, 0);
  assert.equal(scoreTone(s.score), 'good');
});

test('live slider thresholds immediately update redundant pairs, outliers, and score', () => {
  const report = {
    total: 20,
    redundancy: {
      pairs: [
        { pathA: '1.jpg', pathB: '2.jpg', similarity: 0.92 },
        { pathA: '3.jpg', pathB: '4.jpg', similarity: 0.82 },
      ],
    },
    outliers: {
      items: [
        { path: 'x.jpg', distance: 0.50, zScore: 2.8 },
        { path: 'y.jpg', distance: 0.40, zScore: 1.9 },
      ],
    },
    hotspots: [],
    aspect: { entanglement: { tested: false, detected: false, zScore: 0 } },
  };

  const strict = computeLiveHealthSummary(report, 0.88, 2.3);
  const sensitive = computeLiveHealthSummary(report, 0.80, 1.8);

  assert.equal(strict.redundantPairs.length, 1);
  assert.equal(strict.outlierPaths.length, 1);
  assert.equal(sensitive.redundantPairs.length, 2);
  assert.equal(sensitive.outlierPaths.length, 2);
  assert.ok(sensitive.score < strict.score);
});

test('hotspot bias and aspect entanglement substantially reduce health score', () => {
  const report = {
    total: 100,
    redundancy: { pairs: [] },
    outliers: { items: [] },
    hotspots: [{ count: 30, share: 0.30, avgSimilarity: 0.74 }],
    aspect: { entanglement: { tested: true, detected: true, zScore: 12.5, pValue: 0.003 } },
  };
  const s = computeLiveHealthSummary(report, 0.88, 2.3);
  assert.ok(s.score <= 70);
  assert.match(s.verdict, /entanglement/i);
  assert.match(s.verdict, /hotspot/i);
});
