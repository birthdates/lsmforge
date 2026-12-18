/**
 * Compaction engine supporting both:
 * - Leveled Compaction (RocksDB / LevelDB style)
 * - Size-Tiered Compaction (Cassandra / ScyllaDB style)
 *
 * Includes MVCC snapshot-aware deduplication and bottommost tombstone GC.
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { compareInternalKeys } from './skiplist.ts';
import { SSTable } from './sstable.ts';
import type { EngineConfig, Entry } from './types.ts';

export interface CompactionPlan {
  sourceLevel: number;
  targetLevel: number;
  inputs: SSTable[];
}

/** Capacity target (in entries) for a given level under leveled compaction. */
export function getLevelEntryCapacity(level: number, config: EngineConfig): number {
  if (level === 0) return config.l0CompactionTrigger * config.memtableCapacity;
  return config.baseLevelCapacity * Math.pow(config.levelSizeRatio, level - 1);
}

/** Merge multiple sorted SSTable entry streams into a single MVCC-compacted stream. */
export function mergeEntries(
  tables: SSTable[],
  options: {
    oldestSnapshotSeq: number;
    isBottommost: boolean;
  },
): {
  entries: Entry[];
  tombstonesDropped: number;
  versionsShadowed: number;
  inputEntries: number;
} {
  const all: Entry[] = [];
  for (const t of tables) {
    for (const e of t.getAllEntries()) {
      all.push(e);
    }
  }
  all.sort((a, b) => compareInternalKeys(a.key, a.seq, b.key, b.seq));

  const output: Entry[] = [];
  let tombstonesDropped = 0;
  let versionsShadowed = 0;

  let i = 0;
  while (i < all.length) {
    const userKey = all[i].key;
    // Track whether we've already kept a version at or below oldestSnapshotSeq
    let snapshotCovered = false;
    let firstForKey = true;

    while (i < all.length && all[i].key === userKey) {
      const e = all[i];
      i++;

      if (snapshotCovered) {
        // Older than an already-retained entry that covers the oldest active snapshot
        versionsShadowed++;
        continue;
      }

      if (e.seq <= options.oldestSnapshotSeq) {
        snapshotCovered = true;
        if (e.type === 'delete' && options.isBottommost && firstForKey) {
          tombstonesDropped++;
          firstForKey = false;
          continue;
        }
        // If this is a tombstone covering the oldest snapshot and it's bottommost,
        // wait: if there are newer puts above snapshotSeq, we still need the tombstone
        // for readers at oldestSnapshotSeq ONLY if an even older version exists.
        // Since we are bottommost and all older versions are dropped above,
        // dropping a non-first tombstone is safe only if we don't need it for snapshot read.
        if (e.type === 'delete' && options.isBottommost && !firstForKey) {
          tombstonesDropped++;
          continue;
        }
        output.push(e);
        firstForKey = false;
      } else {
        // Newer than oldest active snapshot: keep it so snapshots & latest reads stay consistent
        output.push(e);
        firstForKey = false;
      }
    }
  }

  return {
    entries: output,
    tombstonesDropped,
    versionsShadowed,
    inputEntries: all.length,
  };
}

/** Pick the next compaction plan according to the configured strategy. */
export function selectCompactionPlan(
  levels: SSTable[][],
  config: EngineConfig,
  force = false,
): CompactionPlan | null {
  if (config.strategy === 'leveled') {
    return selectLeveledPlan(levels, config, force);
  }
  return selectSizeTieredPlan(levels, config, force);
}

function selectLeveledPlan(
  levels: SSTable[][],
  config: EngineConfig,
  force: boolean,
): CompactionPlan | null {
  const l0 = levels[0] ?? [];
  const l0Trigger = force ? 2 : config.l0CompactionTrigger;

  // Priority 1: L0 -> L1 when L0 accumulates enough overlapping files
  if (l0.length >= l0Trigger) {
    const l1 = levels[1] ?? [];
    // Find overall key span of L0 tables
    let minKey = l0[0].minKey;
    let maxKey = l0[0].maxKey;
    for (const t of l0) {
      if (t.minKey < minKey) minKey = t.minKey;
      if (t.maxKey > maxKey) maxKey = t.maxKey;
    }
    const overlappingL1 = l1.filter((t) => t.overlapsRange(minKey, maxKey));
    return {
      sourceLevel: 0,
      targetLevel: 1,
      inputs: [...l0, ...overlappingL1],
    };
  }

  // Priority 2: Lk -> Lk+1 when Lk exceeds its target entry capacity
  for (let lvl = 1; lvl < levels.length; lvl++) {
    const tables = levels[lvl];
    if (!tables || tables.length === 0) continue;
    const totalEntries = tables.reduce((acc, t) => acc + t.entryCount, 0);
    const cap = getLevelEntryCapacity(lvl, config);
    if (totalEntries > cap || (force && tables.length >= 2)) {
      const next = levels[lvl + 1] ?? [];
      // Pick the victim with the smallest overlap count in target level (RocksDB MinOverlappingRatio)
      let victim = tables[0];
      let bestOverlap = Infinity;
      for (const t of tables) {
        const overlapCount = next.filter((n) => n.overlapsTable(t)).length;
        if (overlapCount < bestOverlap) {
          bestOverlap = overlapCount;
          victim = t;
        }
      }
      const overlappingNext = next.filter((n) => n.overlapsTable(victim));
      return {
        sourceLevel: lvl,
        targetLevel: lvl + 1,
        inputs: [victim, ...overlappingNext],
      };
    }
  }

  return null;
}

function selectSizeTieredPlan(
  levels: SSTable[][],
  config: EngineConfig,
  force: boolean,
): CompactionPlan | null {
  const minBucket = force ? 2 : config.sizeTierMinBucket;

  for (let lvl = 0; lvl < levels.length; lvl++) {
    const tables = levels[lvl];
    if (!tables || tables.length < minBucket) continue;

    // Group tables into buckets whose entry counts are within a 0.5x–2.0x ratio
    const sorted = [...tables].sort((a, b) => a.entryCount - b.entryCount);
    let bestBucket: SSTable[] = [];
    let currentBucket: SSTable[] = [sorted[0]];

    for (let i = 1; i < sorted.length; i++) {
      const avg =
        currentBucket.reduce((acc, t) => acc + t.entryCount, 0) / currentBucket.length;
      const t = sorted[i];
      if (t.entryCount >= avg * 0.5 && t.entryCount <= avg * 2.0) {
        currentBucket.push(t);
      } else {
        if (currentBucket.length > bestBucket.length) {
          bestBucket = currentBucket;
        }
        currentBucket = [t];
      }
    }
    if (currentBucket.length > bestBucket.length) {
      bestBucket = currentBucket;
    }

    if (bestBucket.length >= minBucket) {
      return {
        sourceLevel: lvl,
        targetLevel: lvl + 1,
        inputs: bestBucket.slice(0, Math.max(minBucket, config.sizeTierMinBucket)),
      };
    }
  }

  return null;
}

/** Count overlapping SSTable pairs inside a level (0 for clean leveled L1+). */
export function countOverlapPairs(tables: SSTable[]): number {
  let pairs = 0;
  for (let i = 0; i < tables.length; i++) {
    for (let j = i + 1; j < tables.length; j++) {
      if (tables[i].overlapsTable(tables[j])) pairs++;
    }
  }
  return pairs;
}
