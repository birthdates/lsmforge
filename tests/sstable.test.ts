import { describe, expect, it } from 'vitest';
import { SSTable } from '../src/engine/sstable.ts';
import type { Entry } from '../src/engine/types.ts';

function makeSortedEntries(count: number): Entry[] {
  const entries: Entry[] = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      key: `user:profile:${String(i).padStart(4, '0')}`,
      value: `payload_${i}`,
      seq: i + 1,
      type: i === 5 ? 'delete' : 'put',
      timestamp: i + 1,
    });
  }
  return entries;
}

describe('SSTable', () => {
  it('compresses shared key prefixes and preserves tombstones', () => {
    const sst = new SSTable(1, 1, makeSortedEntries(20), {
      blockSize: 4,
      bloomBitsPerKey: 10,
    });

    expect(sst.blocks.length).toBe(5);
    expect(sst.compressedBytes).toBeLessThan(sst.rawBytes);
    expect(sst.tombstoneCount).toBe(1);

    const hit = sst.lookup('user:profile:0003');
    expect(hit.entry?.value).toBe('payload_3');
    expect(hit.trace.outcome).toBe('hit');

    const tomb = sst.lookup('user:profile:0005');
    expect(tomb.entry?.type).toBe('delete');
    expect(tomb.trace.outcome).toBe('tombstone');
  });

  it('uses key bounds and Bloom filter to avoid wasted block reads', () => {
    const sst = new SSTable(2, 0, makeSortedEntries(30), {
      blockSize: 5,
      bloomBitsPerKey: 12,
    });

    const outOfRange = sst.lookup('zzzz:9999');
    expect(outOfRange.trace.outcome).toBe('miss-range');
    expect(outOfRange.blocksScanned).toBe(0);

    const inRangeMiss = sst.lookup('user:profile:0003_missing');
    expect(inRangeMiss.entry).toBeNull();
    expect(inRangeMiss.trace.outcome === 'miss-bloom' || inRangeMiss.bloomFalsePositive).toBe(
      true,
    );
  });

  it('performs accurate inclusive range scans', () => {
    const sst = new SSTable(3, 1, makeSortedEntries(20), { blockSize: 4 });
    const rows = sst.rangeScan('user:profile:0004', 'user:profile:0008');
    expect(rows.map((r) => r.key)).toEqual([
      'user:profile:0004',
      'user:profile:0005',
      'user:profile:0006',
      'user:profile:0007',
      'user:profile:0008',
    ]);
  });
});
