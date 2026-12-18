import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findMissingCaptionItems,
  parseAlternatives,
  planVaryReplacements,
} from '../src/js/captionTools.js';

test('findMissingCaptionItems reports captions without term, including blank captions', () => {
  const entries = [
    { path: 'a.jpg', filename: 'a.jpg' },
    { path: 'b.jpg', filename: 'b.jpg' },
    { path: 'c.jpg', filename: 'c.jpg' },
    { path: 'd.jpg', filename: 'd.jpg' },
  ];
  const map = {
    'a.jpg': 'kncptx, widebody car in sunlight',
    'b.jpg': 'carbon fiber spoiler on truck',
    'c.jpg': '',
    'd.jpg': 'KNCPTX, sleek coupe',
  };
  const getCap = (p) => map[p] || '';

  const missingInsensitive = findMissingCaptionItems(entries, getCap, 'kncptx', { caseSensitive: false });
  assert.deepEqual(missingInsensitive.map((x) => x.path), ['b.jpg', 'c.jpg']);

  const missingSensitive = findMissingCaptionItems(entries, getCap, 'kncptx', { caseSensitive: true });
  assert.deepEqual(missingSensitive.map((x) => x.path), ['b.jpg', 'c.jpg', 'd.jpg']);

  const missingWholeWord = findMissingCaptionItems(entries, getCap, 'car', { wholeWord: true });
  assert.deepEqual(missingWholeWord.map((x) => x.path), ['b.jpg', 'c.jpg', 'd.jpg']);
});

test('planVaryReplacements replaces requested percentage evenly across alternatives', () => {
  const entries = Array.from({ length: 10 }, (_, i) => ({ path: `${i}.jpg`, filename: `${i}.jpg` }));
  const map = Object.fromEntries(entries.map((e, i) => [
    e.path,
    i < 8 ? 'widebody coupe with spoiler' : 'sedan with spoiler',
  ]));
  const getCap = (p) => map[p] || '';

  // Deterministic RNG
  let seed = 1;
  const rng = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const plan = planVaryReplacements(entries, getCap, {
    target: 'widebody',
    alternatives: parseAlternatives('flared fenders\nbox-flared'),
    percent: 50,
    rng,
  });

  assert.equal(plan.totalMatching, 8);
  assert.equal(plan.updates.length, 4);
  const altCounts = new Map();
  for (const u of plan.updates) {
    assert.ok(!u.next.includes('widebody'));
    assert.ok(u.next.includes(u.replacement));
    altCounts.set(u.replacement, (altCounts.get(u.replacement) || 0) + 1);
  }
  assert.equal(altCounts.get('flared fenders'), 2);
  assert.equal(altCounts.get('box-flared'), 2);
});
