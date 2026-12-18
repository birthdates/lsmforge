import { describe, expect, it } from 'vitest';
import { BloomFilter } from '../src/engine/bloom.ts';

describe('BloomFilter', () => {
  it('guarantees zero false negatives across 1,000 inserted keys', () => {
    const bf = new BloomFilter(1000, 10);
    for (let i = 0; i < 1000; i++) {
      bf.add(`key:${i}`);
    }
    for (let i = 0; i < 1000; i++) {
      expect(bf.mightContain(`key:${i}`)).toBe(true);
    }
    expect(bf.getItemCount()).toBe(1000);
  });

  it('keeps empirical false-positive rate close to theoretical estimate', () => {
    const n = 500;
    const bf = new BloomFilter(n, 10);
    for (let i = 0; i < n; i++) bf.add(`present:${i}`);

    let falsePositives = 0;
    const probes = 2000;
    for (let i = 0; i < probes; i++) {
      if (bf.mightContain(`absent:${i}`)) falsePositives++;
    }
    const empiricalFpr = falsePositives / probes;
    expect(empiricalFpr).toBeLessThan(0.05);
    expect(bf.getEstimatedFpr()).toBeGreaterThan(0);
    expect(bf.getEstimatedFpr()).toBeLessThan(0.02);
  });

  it('round-trips cleanly through JSON serialization', () => {
    const bf = new BloomFilter(128, 12);
    const keys = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
    for (const k of keys) bf.add(k);

    const restored = BloomFilter.fromJSON(bf.toJSON());
    for (const k of keys) {
      expect(restored.mightContain(k)).toBe(true);
    }
    expect(restored.getStats().bitSample.length).toBeGreaterThan(0);
  });
});
