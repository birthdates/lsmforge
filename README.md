# LSMForge

[![CI](https://github.com/birthdates/lsmforge/actions/workflows/ci.yml/badge.svg)](https://github.com/birthdates/lsmforge/actions/workflows/ci.yml)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)](https://www.typescriptlang.org/)

**LSMForge** is an interactive **Log-Structured Merge-Tree (LSM-Tree) storage engine, compaction analyzer, and MVCC workbench** built in TypeScript with React and a companion CLI.

It implements real database internals from scratch—including a **CRC32 Write-Ahead Log**, probabilistic **SkipList MemTable**, **prefix-compressed SSTables** with sparse fence indices, **double-hashed Bloom Filters**, **MVCC point-in-time snapshots**, and both **Leveled** (RocksDB-style) and **Size-Tiered** (Cassandra-style) compaction.

---

## Architecture

![LSMForge Architecture](docs/images/architecture.svg)

## Key Features

- **Real Storage Engine Core (`src/engine/`)**: Zero UI dependencies; reusable from Node, CLI, or browser.
- **Write-Ahead Log (WAL) & Crash Recovery**: IEEE CRC32 checksummed records, torn-tail corruption injection, safe replay, and truncation after flush.
- **SkipList MemTable**: Probabilistic towers ordered by MVCC composite keys `(userKey ASC, seq DESC)`.
- **Prefix-Compressed SSTables**: Shared-prefix key encoding, sparse fence-pointer binary search, and embedded Bloom Filters (`FNV-1a` + `Murmur3` double hashing).
- **Interactive SSTable Inspector**: Click any on-disk SSTable bar in the web UI to inspect its **Bloom filter bit array heatmap**, compression ratio, tombstones, and prefix-compressed data blocks.
- **Two Compaction Strategies**: Switch live between **Leveled** and **Size-Tiered** compaction to watch the **RUM Conjecture** tradeoff unfold in real time.
- **Step-by-Step Read-Path Tracer**: Execute `GET` / `PUT` / `DELETE` / `SCAN` (with optional MVCC snapshot pinning) and trace every MemTable, range check, Bloom filter skip, and false positive.
- **Differential Fuzz-Tested**: Verified with 1,000-op randomized workloads (including mid-workload simulated crashes and WAL recovery) against a reference `Map` oracle for both compaction strategies.

---

## Measured RUM Conjecture Benchmarks

![RUM Benchmark Comparison](docs/images/benchmark.svg)

### Real CLI Output

```text
$ npm run cli:bench

╭──────────────────────────────────────────────────────────────────╮
│  LSMForge v1.0.0  │  Compaction Strategy Benchmark (Leveled vs Size-Tiered)│
╰──────────────────────────────────────────────────────────────────╯

Workload         Strategy      WA       RA       SA       Bloom    Comp   SSTs
─────────────────────────────────────────────────────────────────────────
mixed-ycsb       leveled       5.56x    4.02     1.54x    71.3%    21     8
mixed-ycsb       size-tiered   4.01x    4.95     1.96x    73.7%    9      10

random-write     leveled       5.88x    4.93     2.20x    69.2%    40     13
random-write     size-tiered   3.97x    6.01     2.28x    72.3%    15     13

overwrite-hot    leveled       3.32x    1.25     1.18x    48.5%    15     1
overwrite-hot    size-tiered   3.07x    1.35     4.25x    50.7%    12     4

read-heavy       leveled       4.27x    2.64     1.50x    81.5%    5      5
read-heavy       size-tiered   3.17x    2.78     1.80x    81.2%    2      6

Write Amplification Comparison (mixed-ycsb, 600 ops):
   Leveled      ████████████████████████████ 5.56x
   Size-Tiered  ████████████████████░░░░░░░░ 4.01x
```

```text
$ npm run cli:demo

1. Ingesting 60 writes + deletes (auto-flush & compaction)...
   ✓ Created MVCC Snapshot before-overwrite @ seq=31

2. MVCC Time-Travel Read Verification:
   LATEST   get("k:0010")              => v_new_latest (seq 33)
   SNAPSHOT get("k:0010", seq=32)      => v_old_snapshot (seq 32)

3. Read Path Trace (Bloom Filter Miss):
   · [memtable] Not found in active MemTable (1 entries)
   ○ [sstable L0] Skipped SST-5: key outside [k:0003, k:0040]
   ○ [sstable L1] Skipped SST-4: key outside [k:0000, k:0045]

4. Crash & WAL CRC32 Recovery Simulation:
   ✖ CRASH! Lost 3 in-memory MemTable entries (+ simulated torn tail CRC32 error)
   ✓ WAL replayed 3 records -> recovered 2 valid, skipped 1 corrupt tail record(s)
   ✓ Verified get("k:0777") after recovery => durable_in_wal (zero acknowledged data loss)
```

---

## Quick Start

```bash
# Install dependencies
npm install

# Launch the interactive web workbench
npm run dev

# Run the CLI walkthrough, benchmark, or manifest inspector
npm run cli:demo
npm run cli:bench
npm run cli:inspect

# Run type-checking, unit + differential fuzz tests, and production build
npm run typecheck
npm test
npm run build
```

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Internal formats, MVCC ordering, Bloom filter math, and compaction tombstone GC invariants.

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see the [LICENSE](./LICENSE) file for the full license text.
