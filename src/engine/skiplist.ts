/**
 * Probabilistic Skip List MemTable supporting MVCC internal key ordering:
 *   userKey ASC, seq DESC
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { SeededRNG } from './hash.ts';
import type { Entry, SkipListNodeView } from './types.ts';
import { estimateEntryBytes } from './types.ts';

const MAX_LEVEL = 12;
const P = 0.5;

class SkipNode {
  public readonly entry: Entry | null;
  public readonly forward: Array<SkipNode | null>;

  constructor(entry: Entry | null, height: number) {
    this.entry = entry;
    this.forward = new Array<SkipNode | null>(height).fill(null);
  }
}

/** Compare two MVCC entries by (userKey ASC, seq DESC). */
export function compareInternalKeys(
  aKey: string,
  aSeq: number,
  bKey: string,
  bSeq: number,
): number {
  if (aKey < bKey) return -1;
  if (aKey > bKey) return 1;
  // Higher sequence numbers come first so the latest visible version is hit first
  return bSeq - aSeq;
}

export class SkipListMemTable {
  private readonly head: SkipNode;
  private readonly rng: SeededRNG;
  private currentLevel = 1;
  private entryCount = 0;
  private byteSize = 0;

  constructor(seed = 42) {
    this.head = new SkipNode(null, MAX_LEVEL);
    this.rng = new SeededRNG(seed);
  }

  private randomHeight(): number {
    let h = 1;
    while (h < MAX_LEVEL && this.rng.next() < P) {
      h++;
    }
    return h;
  }

  /** Insert an MVCC entry into the skip list in O(log n) expected time. */
  insert(entry: Entry): void {
    const update = new Array<SkipNode>(MAX_LEVEL);
    let curr = this.head;

    for (let i = this.currentLevel - 1; i >= 0; i--) {
      while (curr.forward[i] !== null) {
        const nextEntry = curr.forward[i]!.entry!;
        if (compareInternalKeys(nextEntry.key, nextEntry.seq, entry.key, entry.seq) < 0) {
          curr = curr.forward[i]!;
        } else {
          break;
        }
      }
      update[i] = curr;
    }

    const candidate = curr.forward[0];
    if (
      candidate !== null &&
      candidate.entry!.key === entry.key &&
      candidate.entry!.seq === entry.seq
    ) {
      // Exact same internal key: replace in place
      this.byteSize -= estimateEntryBytes(candidate.entry!.key, candidate.entry!.value);
      const updatedNode = new SkipNode(entry, candidate.forward.length);
      for (let i = 0; i < candidate.forward.length; i++) {
        updatedNode.forward[i] = candidate.forward[i];
        update[i].forward[i] = updatedNode;
      }
      this.byteSize += estimateEntryBytes(entry.key, entry.value);
      return;
    }

    const height = this.randomHeight();
    if (height > this.currentLevel) {
      for (let i = this.currentLevel; i < height; i++) {
        update[i] = this.head;
      }
      this.currentLevel = height;
    }

    const node = new SkipNode(entry, height);
    for (let i = 0; i < height; i++) {
      node.forward[i] = update[i].forward[i];
      update[i].forward[i] = node;
    }

    this.entryCount++;
    this.byteSize += estimateEntryBytes(entry.key, entry.value);
  }

  /**
   * Look up the newest entry for `key` with `entry.seq <= snapshotSeq`.
   * Returns null if not present in this MemTable.
   */
  get(key: string, snapshotSeq = Number.MAX_SAFE_INTEGER): Entry | null {
    let curr = this.head;
    for (let i = this.currentLevel - 1; i >= 0; i--) {
      while (curr.forward[i] !== null) {
        const nextEntry = curr.forward[i]!.entry!;
        if (compareInternalKeys(nextEntry.key, nextEntry.seq, key, snapshotSeq) < 0) {
          curr = curr.forward[i]!;
        } else {
          break;
        }
      }
    }

    curr = curr.forward[0]!;
    while (curr !== null && curr.entry!.key === key) {
      if (curr.entry!.seq <= snapshotSeq) {
        return curr.entry!;
      }
      curr = curr.forward[0]!;
    }
    return null;
  }

  /** Export all entries in sorted (key ASC, seq DESC) order. */
  getAllEntries(): Entry[] {
    const out: Entry[] = [];
    let curr = this.head.forward[0];
    while (curr !== null) {
      out.push(curr.entry!);
      curr = curr.forward[0];
    }
    return out;
  }

  /** Range scan returning entries whose userKey is in [startKey, endKey]. */
  rangeScan(startKey: string, endKey: string, snapshotSeq = Number.MAX_SAFE_INTEGER): Entry[] {
    const out: Entry[] = [];
    let curr: SkipNode | null = this.head;
    for (let i = this.currentLevel - 1; i >= 0; i--) {
      while (curr.forward[i] !== null && curr.forward[i]!.entry!.key < startKey) {
        curr = curr.forward[i]!;
      }
    }
    curr = curr.forward[0];
    while (curr !== null && curr.entry!.key <= endKey) {
      if (curr.entry!.seq <= snapshotSeq) {
        out.push(curr.entry!);
      }
      curr = curr.forward[0];
    }
    return out;
  }

  /** View of skip list nodes including tower heights for interactive visualization. */
  toNodeViews(): SkipListNodeView[] {
    const out: SkipListNodeView[] = [];
    let curr = this.head.forward[0];
    while (curr !== null) {
      const e = curr.entry!;
      out.push({
        key: e.key,
        value: e.value,
        seq: e.seq,
        type: e.type,
        height: curr.forward.length,
      });
      curr = curr.forward[0];
    }
    return out;
  }

  size(): number {
    return this.entryCount;
  }

  getByteSize(): number {
    return this.byteSize;
  }

  getHeight(): number {
    return this.currentLevel;
  }

  clear(): void {
    this.head.forward.fill(null);
    this.currentLevel = 1;
    this.entryCount = 0;
    this.byteSize = 0;
  }
}
