import { describe, expect, it } from 'vitest';
import { SkipListMemTable } from '../src/engine/skiplist.ts';

describe('SkipListMemTable', () => {
  it('orders internal keys by (userKey ASC, seq DESC) for MVCC', () => {
    const mem = new SkipListMemTable(42);
    mem.insert({ key: 'k:0002', value: 'v1', seq: 1, type: 'put', timestamp: 1 });
    mem.insert({ key: 'k:0001', value: 'a1', seq: 2, type: 'put', timestamp: 2 });
    mem.insert({ key: 'k:0002', value: 'v2', seq: 3, type: 'put', timestamp: 3 });
    mem.insert({ key: 'k:0002', value: null, seq: 4, type: 'delete', timestamp: 4 });

    expect(mem.get('k:0002')?.type).toBe('delete');
    expect(mem.get('k:0002', 3)?.value).toBe('v2');
    expect(mem.get('k:0002', 2)?.value).toBe('v1');
    expect(mem.get('k:0002', 0)).toBeNull();
    expect(mem.get('k:0001')?.value).toBe('a1');
  });

  it('supports deterministic range scans with snapshot visibility', () => {
    const mem = new SkipListMemTable(7);
    for (let i = 1; i <= 10; i++) {
      mem.insert({
        key: `k:${String(i).padStart(2, '0')}`,
        value: `val${i}`,
        seq: i,
        type: 'put',
        timestamp: i,
      });
    }
    const res = mem.rangeScan('k:03', 'k:07', 5);
    expect(res.map((e) => e.key)).toEqual(['k:03', 'k:04', 'k:05']);
  });

  it('clears state properly', () => {
    const mem = new SkipListMemTable(1);
    mem.insert({ key: 'x', value: '1', seq: 1, type: 'put', timestamp: 1 });
    expect(mem.size()).toBe(1);
    mem.clear();
    expect(mem.size()).toBe(0);
    expect(mem.get('x')).toBeNull();
  });
});
