/**
 * Sorted String Table (SSTable) with:
 * - Prefix-compressed data blocks
 * - Sparse fence-pointer index block
 * - Embedded Bloom Filter
 * - Footer metadata & exact read-path tracing
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { BloomFilter } from './bloom.ts';
import type { DataBlock, Entry, ReadTraceStep, SSTableSummary } from './types.ts';
import { estimateEntryBytes } from './types.ts';

function sharedPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

export interface SSTableLookupResult {
  entry: Entry | null;
  trace: ReadTraceStep;
  bloomSaved: boolean;
  bloomFalsePositive: boolean;
  blocksScanned: number;
}

export class SSTable {
  public readonly id: number;
  public readonly level: number;
  public readonly minKey: string;
  public readonly maxKey: string;
  public readonly minSeq: number;
  public readonly maxSeq: number;
  public readonly entryCount: number;
  public readonly tombstoneCount: number;
  public readonly rawBytes: number;
  public readonly compressedBytes: number;
  public readonly blocks: DataBlock[];
  public readonly fenceKeys: string[];
  public readonly bloom: BloomFilter;
  public readonly createdAtOp: number;
  public readonly compactionCount: number;

  constructor(
    id: number,
    level: number,
    sortedEntries: Entry[],
    options: {
      blockSize?: number;
      bloomBitsPerKey?: number;
      createdAtOp?: number;
      compactionCount?: number;
    } = {},
  ) {
    if (sortedEntries.length === 0) {
      throw new Error('Cannot build an empty SSTable');
    }

    const blockSize = Math.max(1, options.blockSize ?? 4);
    const bitsPerKey = options.bloomBitsPerKey ?? 10;

    this.id = id;
    this.level = level;
    this.createdAtOp = options.createdAtOp ?? 0;
    this.compactionCount = options.compactionCount ?? 0;

    // Build Bloom filter over unique user keys
    const uniqueKeys = new Set<string>();
    for (const e of sortedEntries) uniqueKeys.add(e.key);
    this.bloom = new BloomFilter(uniqueKeys.size, bitsPerKey);
    for (const k of uniqueKeys) this.bloom.add(k);

    // Build prefix-compressed data blocks & sparse fence index
    this.blocks = [];
    this.fenceKeys = [];

    let minSeq = Infinity;
    let maxSeq = -Infinity;
    let tombstones = 0;
    let rawBytes = 0;
    let compressedBytes = 0;

    for (let i = 0; i < sortedEntries.length; i += blockSize) {
      const slice = sortedEntries.slice(i, i + blockSize);
      const blockEntries: DataBlock['entries'] = [];
      let prevKey = '';
      let bRaw = 0;
      let bComp = 0;

      for (const e of slice) {
        if (e.seq < minSeq) minSeq = e.seq;
        if (e.seq > maxSeq) maxSeq = e.seq;
        if (e.type === 'delete') tombstones++;

        const shared = prevKey ? sharedPrefixLength(prevKey, e.key) : 0;
        const suffix = e.key.slice(shared);
        prevKey = e.key;

        const eRaw = estimateEntryBytes(e.key, e.value);
        // Compressed entry replaces full key with 2-byte shared-prefix len + suffix
        const eComp = eRaw - shared + 2;
        bRaw += eRaw;
        bComp += Math.max(8, eComp);

        blockEntries.push({
          sharedPrefixLen: shared,
          suffixKey: suffix,
          fullKey: e.key,
          value: e.value,
          seq: e.seq,
          type: e.type,
        });
      }

      const block: DataBlock = {
        firstKey: slice[0].key,
        lastKey: slice[slice.length - 1].key,
        rawBytes: bRaw,
        compressedBytes: bComp,
        entries: blockEntries,
      };
      this.blocks.push(block);
      this.fenceKeys.push(block.firstKey);
      rawBytes += bRaw;
      compressedBytes += bComp;
    }

    // Add Bloom filter + sparse index + footer overhead
    const metadataBytes = this.bloom.getByteSize() + this.fenceKeys.length * 12 + 32;

    this.minKey = sortedEntries[0].key;
    this.maxKey = sortedEntries[sortedEntries.length - 1].key;
    this.minSeq = minSeq;
    this.maxSeq = maxSeq;
    this.entryCount = sortedEntries.length;
    this.tombstoneCount = tombstones;
    this.rawBytes = rawBytes + metadataBytes;
    this.compressedBytes = compressedBytes + metadataBytes;
  }

  /** Check whether this SSTable's key range overlaps [startKey, endKey]. */
  overlapsRange(startKey: string, endKey: string): boolean {
    return this.minKey <= endKey && this.maxKey >= startKey;
  }

  /** Check whether this SSTable overlaps another SSTable's key range. */
  overlapsTable(other: SSTable): boolean {
    return this.overlapsRange(other.minKey, other.maxKey);
  }

  /** Binary search the sparse fence index to find candidate block indices. */
  private findCandidateBlockIndex(key: string): number {
    let lo = 0;
    let hi = this.blocks.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.fenceKeys[mid] <= key) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  /** Point lookup returning exact trace metadata for the interactive read-path tracer. */
  lookup(key: string, snapshotSeq = Number.MAX_SAFE_INTEGER): SSTableLookupResult {
    // 1. Key-range fence check
    if (key < this.minKey || key > this.maxKey) {
      return {
        entry: null,
        bloomSaved: false,
        bloomFalsePositive: false,
        blocksScanned: 0,
        trace: {
          layer: 'sstable',
          level: this.level,
          sstableId: this.id,
          outcome: 'miss-range',
          keyRange: [this.minKey, this.maxKey],
          detail: `Skipped SST-${this.id}: key outside [${this.minKey}, ${this.maxKey}]`,
          blocksScanned: 0,
        },
      };
    }

    // 2. Bloom filter check
    const bloomPositive = this.bloom.mightContain(key);
    if (!bloomPositive) {
      return {
        entry: null,
        bloomSaved: true,
        bloomFalsePositive: false,
        blocksScanned: 0,
        trace: {
          layer: 'sstable',
          level: this.level,
          sstableId: this.id,
          outcome: 'miss-bloom',
          keyRange: [this.minKey, this.maxKey],
          bloomChecked: true,
          bloomPositive: false,
          blocksScanned: 0,
          detail: `Bloom filter rejected "${key}" in SST-${this.id} (0 disk blocks read)`,
        },
      };
    }

    // 3. Binary search sparse index & scan block(s) for matching userKey with seq <= snapshotSeq
    const startIdx = this.findCandidateBlockIndex(key);
    let blocksScanned = 0;
    let sawAnyKeyMatch = false;

    for (let bi = startIdx; bi < this.blocks.length; bi++) {
      const block = this.blocks[bi];
      if (block.firstKey > key) break;
      blocksScanned++;

      for (const e of block.entries) {
        if (e.fullKey > key) break;
        if (e.fullKey === key) {
          sawAnyKeyMatch = true;
          if (e.seq <= snapshotSeq) {
            const entry: Entry = {
              key: e.fullKey,
              value: e.value,
              seq: e.seq,
              type: e.type,
              timestamp: 0,
            };
            const isTombstone = e.type === 'delete';
            return {
              entry,
              bloomSaved: false,
              bloomFalsePositive: false,
              blocksScanned,
              trace: {
                layer: 'sstable',
                level: this.level,
                sstableId: this.id,
                outcome: isTombstone ? 'tombstone' : 'hit',
                keyRange: [this.minKey, this.maxKey],
                bloomChecked: true,
                bloomPositive: true,
                blocksScanned,
                detail: isTombstone
                  ? `Tombstone hit for "${key}" @ seq ${e.seq} in SST-${this.id}`
                  : `Found "${key}" = "${e.value}" @ seq ${e.seq} in SST-${this.id} (${blocksScanned} block${blocksScanned === 1 ? '' : 's'})`,
              },
            };
          }
        }
      }
      if (block.lastKey > key) break;
    }

    // Key was in range, Bloom returned true, yet key not present -> Bloom false positive!
    const isFalsePositive = !sawAnyKeyMatch;
    return {
      entry: null,
      bloomSaved: false,
      bloomFalsePositive: isFalsePositive,
      blocksScanned,
      trace: {
        layer: 'sstable',
        level: this.level,
        sstableId: this.id,
        outcome: isFalsePositive ? 'false-positive' : 'miss-block',
        keyRange: [this.minKey, this.maxKey],
        bloomChecked: true,
        bloomPositive: true,
        blocksScanned,
        detail: isFalsePositive
          ? `Bloom false positive on SST-${this.id} (scanned ${blocksScanned} block${blocksScanned === 1 ? '' : 's'})`
          : `No visible version <= seq ${snapshotSeq} in SST-${this.id}`,
      },
    };
  }

  /** Export all entries in sorted (key ASC, seq DESC) order. */
  getAllEntries(): Entry[] {
    const out: Entry[] = [];
    for (const block of this.blocks) {
      for (const e of block.entries) {
        out.push({
          key: e.fullKey,
          value: e.value,
          seq: e.seq,
          type: e.type,
          timestamp: 0,
        });
      }
    }
    return out;
  }

  /** Return all entries in [startKey, endKey]. */
  rangeScan(startKey: string, endKey: string): Entry[] {
    if (!this.overlapsRange(startKey, endKey)) return [];
    const out: Entry[] = [];
    const startIdx = this.findCandidateBlockIndex(startKey);
    for (let bi = startIdx; bi < this.blocks.length; bi++) {
      const block = this.blocks[bi];
      if (block.firstKey > endKey) break;
      for (const e of block.entries) {
        if (e.fullKey > endKey) return out;
        if (e.fullKey >= startKey) {
          out.push({
            key: e.fullKey,
            value: e.value,
            seq: e.seq,
            type: e.type,
            timestamp: 0,
          });
        }
      }
    }
    return out;
  }

  /** Summary metadata for UI tables and CLI inspectors. */
  getSummary(): SSTableSummary {
    return {
      id: this.id,
      level: this.level,
      minKey: this.minKey,
      maxKey: this.maxKey,
      minSeq: this.minSeq,
      maxSeq: this.maxSeq,
      entryCount: this.entryCount,
      tombstoneCount: this.tombstoneCount,
      rawBytes: this.rawBytes,
      compressedBytes: this.compressedBytes,
      compressionRatio: this.compressedBytes > 0 ? this.rawBytes / this.compressedBytes : 1,
      blockCount: this.blocks.length,
      bloom: this.bloom.getStats(),
      createdAtOp: this.createdAtOp,
      compactionCount: this.compactionCount,
    };
  }
}
