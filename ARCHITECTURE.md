# LSMForge Architecture

This document explains the internal data structures, invariants, and design decisions behind `LSMForge`.

## Module Overview

The repository separates the pure-TypeScript storage engine from both its CLI and React web workbench:

```text
src/
├── engine/              # Zero-dependency storage engine core
│   ├── hash.ts          # IEEE CRC32, FNV-1a, Murmur3 finalizer, Mulberry32 PRNG
│   ├── bloom.ts         # Kirsch-Mitzenmacher double-hashed Bloom filter
│   ├── skiplist.ts      # Probabilistic SkipList MemTable (MVCC ordered)
│   ├── wal.ts           # Framed Write-Ahead Log with CRC32 recovery
│   ├── sstable.ts       # Prefix-compressed SSTable + sparse fence index
│   ├── compaction.ts    # Leveled & Size-Tiered planners + MVCC merger
│   ├── workload.ts      # Deterministic workload generator (6 profiles)
│   ├── engine.ts        # LSMEngine orchestrator, snapshots, RUM metrics
│   └── types.ts         # Shared domain types and defaults
├── cli/
│   └── index.ts         # demo, bench, and inspect terminal commands
└── web/
    ├── App.tsx          # Interactive workbench UI
    ├── styles.css       # Dark engineering console theme
    └── components/      # KeyRangeMap, SparklineChart, SSTableInspectorModal
```

## Internal Key Ordering (MVCC)

Every record is ordered by the composite internal key:

```text
(userKey ASC, seq DESC)
```

Because higher sequence numbers sort first, point lookups and range scans naturally encounter the newest visible version (`entry.seq <= snapshotSeq`) before older versions. Deletes append a **tombstone** entry (`type: 'delete', value: null`) with a monotonically increasing sequence number instead of mutating immutable SSTables in place.

## Write-Ahead Log (WAL)

Each `put()` or `delete()` appends a framed record to the WAL before inserting into the active SkipList MemTable:

```text
seq | type | timestamp | keyLen:key | valLen:value   +   IEEE CRC32
```

When a crash is simulated:
1. Active and immutable MemTables are wiped from RAM.
2. On recovery, `WAL.replay(lastFlushedMaxSeq)` verifies every record's CRC32 checksum.
3. Corrupted tail records (e.g., torn writes during sudden power loss) are skipped safely, while all prior durable records are rebuilt into a fresh MemTable.

Once an MemTable is flushed to an L0 SSTable, `WAL.truncateUpTo(table.maxSeq)` drops records already persisted on disk.

## SSTable Format

Each immutable SSTable stores:
- **Prefix-compressed data blocks**: consecutive keys encode `(sharedPrefixLen, suffix)` rather than repeating common prefixes.
- **Sparse fence index**: first key of each data block, binary-searched on every point lookup.
- **Embedded Bloom Filter**: sized with `m = max(64, ceil(n * bitsPerKey))` bits and `k = round(bitsPerKey * ln(2))` hash functions using double hashing (`h_i = h1 + i * h2`).
  Theoretical false-positive probability: $(1 - e^{-kn/m})^k$.
- **Metadata footer**: key bounds `[minKey, maxKey]`, sequence range `[minSeq, maxSeq]`, tombstone count, and raw vs compressed bytes.

## Compaction Strategies & Correctness Invariant

`LSMForge` implements two classic compaction strategies:

1. **Leveled Compaction** (RocksDB / LevelDB style):
   - Triggers `L0 -> L1` when `|L0| >= l0CompactionTrigger`.
   - Triggers `Lk -> Lk+1` when level entry count exceeds `baseLevelCapacity * levelSizeRatio^(k-1)`, choosing the victim SSTable with the smallest overlap count in the target level.
   - Guarantees disjoint key ranges in `L1+` for low space and read amplification.

2. **Size-Tiered Compaction** (Cassandra / ScyllaDB style):
   - Groups SSTables whose sizes fall within a `0.5x–2.0x` ratio bucket.
   - Merges the bucket into the next level to minimize write amplification during write bursts.

### Critical Tombstone GC Invariant

A tombstone may **only** be dropped during compaction when:
1. No active MVCC snapshot has `snapshot.seq < tombstone.seq`, AND
2. No excluded (non-input) SSTable at `sourceLevel`, `targetLevel`, **or any deeper level** overlaps the compaction span `[spanMin, spanMax]`.

Without checking excluded tables at `sourceLevel` and `targetLevel` (especially under size-tiered compaction), dropping a tombstone would silently resurrect older shadowed values during subsequent reads. This invariant is continuously verified by our 1,000-op differential fuzz tests in `tests/engine.test.ts`.
