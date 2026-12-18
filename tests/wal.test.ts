import { describe, expect, it } from 'vitest';
import { WriteAheadLog } from '../src/engine/wal.ts';

describe('WriteAheadLog', () => {
  it('appends and replays valid records cleanly with CRC32 verification', () => {
    const wal = new WriteAheadLog();
    wal.append({ key: 'k1', value: 'v1', seq: 1, type: 'put', timestamp: 1 });
    wal.append({ key: 'k2', value: 'v2', seq: 2, type: 'put', timestamp: 2 });
    wal.append({ key: 'k1', value: null, seq: 3, type: 'delete', timestamp: 3 });

    const replay = wal.replay(0);
    expect(replay.scanned).toBe(3);
    expect(replay.corruptedSkipped).toBe(0);
    expect(replay.recovered.map((r) => [r.key, r.value, r.seq])).toEqual([
      ['k1', 'v1', 1],
      ['k2', 'v2', 2],
      ['k1', null, 3],
    ]);
  });

  it('detects and skips torn tail records via CRC32 mismatch', () => {
    const wal = new WriteAheadLog();
    wal.append({ key: 'durable', value: 'ok', seq: 1, type: 'put', timestamp: 1 });
    wal.append({ key: 'torn', value: 'bad', seq: 2, type: 'put', timestamp: 2 });
    expect(wal.corruptTail()).toBe(true);

    const replay = wal.replay(0);
    expect(replay.corruptedSkipped).toBe(1);
    expect(replay.recovered).toHaveLength(1);
    expect(replay.recovered[0].key).toBe('durable');
  });

  it('truncates records already flushed to SSTables', () => {
    const wal = new WriteAheadLog();
    wal.append({ key: 'a', value: '1', seq: 1, type: 'put', timestamp: 1 });
    wal.append({ key: 'b', value: '2', seq: 2, type: 'put', timestamp: 2 });
    wal.append({ key: 'c', value: '3', seq: 3, type: 'put', timestamp: 3 });

    const dropped = wal.truncateUpTo(2);
    expect(dropped).toBe(2);
    expect(wal.getStats().recordCount).toBe(1);
    expect(wal.replay(0).recovered[0].key).toBe('c');
  });
});
