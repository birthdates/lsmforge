import { describe, expect, it } from 'vitest';
import { LSMEngine } from '../src/engine/engine.ts';
import { formatKey, SeededRNG } from '../src/engine/hash.ts';
import type { CompactionStrategy } from '../src/engine/types.ts';

describe('LSMEngine', () => {
  it('supports MVCC point-in-time snapshots across overwrites and compaction', () => {
    const engine = new LSMEngine({
      memtableCapacity: 4,
      l0CompactionTrigger: 2,
      baseLevelCapacity: 8,
      bloomBitsPerKey: 10,
    });

    engine.put('k:0001', 'v1');
    engine.put('k:0002', 'a1');
    const snap1 = engine.createSnapshot('s1');

    engine.put('k:0001', 'v2');
    engine.delete('k:0002');
    // Force flushes & compactions while snap1 is pinned
    for (let i = 10; i < 30; i++) {
      engine.put(formatKey(i), `pad_${i}`);
    }
    engine.flushMemtable();
    engine.runCompaction(true);

    expect(engine.get('k:0001').value).toBe('v2');
    expect(engine.get('k:0002').found).toBe(false);

    // Historical snapshot remains completely intact!
    expect(engine.get('k:0001', snap1.seq).value).toBe('v1');
    expect(engine.get('k:0002', snap1.seq).value).toBe('a1');

    engine.releaseSnapshot(snap1.id);
    expect(engine.getStateSnapshot().snapshots).toHaveLength(0);
  });

  it('recovers zero acknowledged data loss after crash and skips torn tail', () => {
    const engine = new LSMEngine({ memtableCapacity: 20 });
    engine.put('k:0001', 'safe_1');
    engine.put('k:0002', 'safe_2');
    engine.put('k:0003', 'torn_3');

    engine.simulateCrash(true);
    expect(engine.isCrashed()).toBe(true);
    expect(() => engine.get('k:0001')).toThrow();

    const report = engine.recoverFromWAL();
    expect(engine.isCrashed()).toBe(false);
    expect(report.recoveredEntries).toBe(2);
    expect(report.corruptedRecordsSkipped).toBe(1);
    expect(engine.get('k:0001').value).toBe('safe_1');
    expect(engine.get('k:0002').value).toBe('safe_2');
    expect(engine.get('k:0003').found).toBe(false);
  });

  it('garbage-collects tombstones when compacting to bottommost level with no snapshots', () => {
    const engine = new LSMEngine({
      memtableCapacity: 4,
      l0CompactionTrigger: 2,
      baseLevelCapacity: 8,
    });

    engine.put('k:0001', 'temp');
    engine.flushMemtable();
    engine.delete('k:0001');
    engine.flushMemtable();
    engine.runCompaction(true);

    expect(engine.get('k:0001').found).toBe(false);
    expect(engine.getMetrics().tombstonesDropped).toBeGreaterThanOrEqual(1);
  });

  for (const strategy of ['leveled', 'size-tiered'] as CompactionStrategy[]) {
    it(`matches reference Map oracle across 1,000 random ops (${strategy})`, () => {
      const engine = new LSMEngine({
        strategy,
        memtableCapacity: 7,
        l0CompactionTrigger: 3,
        baseLevelCapacity: 14,
        levelSizeRatio: 2,
        sizeTierMinBucket: 3,
        bloomBitsPerKey: 8,
        seed: 123,
      });
      const oracle = new Map<string, string>();
      const rng = new SeededRNG(strategy === 'leveled' ? 9001 : 9002);
      const keyspace = 80;

      for (let i = 0; i < 1000; i++) {
        const r = rng.next();
        const key = formatKey(rng.nextInt(0, keyspace));
        if (r < 0.5) {
          const val = `v_${i}_${rng.nextInt(1, 99)}`;
          engine.put(key, val);
          oracle.set(key, val);
        } else if (r < 0.7) {
          engine.delete(key);
          oracle.delete(key);
        } else if (r < 0.9) {
          const res = engine.get(key);
          const expected = oracle.get(key);
          if (expected === undefined) {
            expect(res.found).toBe(false);
          } else {
            expect(res.found).toBe(true);
            expect(res.value).toBe(expected);
          }
        } else {
          // Occasional simulated crash + clean WAL recovery mid-workload
          engine.simulateCrash(false);
          engine.recoverFromWAL();
        }
      }

      // Final exhaustive key-by-key verification
      for (let k = 0; k <= keyspace; k++) {
        const key = formatKey(k);
        const res = engine.get(key);
        const expected = oracle.get(key);
        expect(res.found).toBe(expected !== undefined);
        expect(res.value).toBe(expected ?? null);
      }

      // Verify full range scan matches sorted oracle entries
      const scan = engine.scan(formatKey(0), formatKey(keyspace));
      const expectedKeys = [...oracle.keys()].sort();
      expect(scan.entries.map((e) => e.key)).toEqual(expectedKeys);
      for (const e of scan.entries) {
        expect(e.value).toBe(oracle.get(e.key));
      }
    });
  }
});
