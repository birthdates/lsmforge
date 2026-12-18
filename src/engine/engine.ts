/**
 * Main LSMForge Storage Engine orchestrator.
 *
 * Write Path: Client -> WAL (CRC32) -> Active SkipList MemTable -> Flush -> L0 SSTable -> Compaction
 * Read Path:  Active MemTable -> Immutable MemTable(s) -> L0 SSTables (newest first) -> L1+ SSTables
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

import {
  countOverlapPairs,
  getLevelEntryCapacity,
  mergeEntries,
  selectCompactionPlan,
} from './compaction.ts';
import { compareInternalKeys, SkipListMemTable } from './skiplist.ts';
import { SSTable } from './sstable.ts';
import type {
  CompactionResult,
  CrashRecoveryReport,
  EngineConfig,
  EngineEvent,
  EngineMetrics,
  EngineStateSnapshot,
  Entry,
  EventKind,
  LevelStats,
  MetricsPoint,
  MVCCSnapshot,
  RangeScanResult,
  ReadResult,
  ReadTraceStep,
} from './types.ts';
import { DEFAULT_CONFIG, estimateEntryBytes } from './types.ts';
import { WriteAheadLog } from './wal.ts';

export class LSMEngine {
  private config: EngineConfig;
  private wal: WriteAheadLog;
  private activeMemtable: SkipListMemTable;
  private immutableMemtables: SkipListMemTable[] = [];
  private levels: SSTable[][] = [[]];
  private snapshots: MVCCSnapshot[] = [];
  private events: EngineEvent[] = [];
  private history: MetricsPoint[] = [];

  private seq = 0;
  private opCount = 0;
  private nextTableId = 1;
  private nextCompactionId = 1;
  private nextSnapshotId = 1;
  private nextEventId = 1;
  private lastFlushedMaxSeq = 0;
  private crashed = false;

  // Counters for RUM conjecture metrics
  private writes = 0;
  private deletes = 0;
  private reads = 0;
  private scans = 0;
  private flushes = 0;
  private compactions = 0;
  private userBytesWritten = 0;
  private diskBytesWritten = 0;
  private diskBytesRead = 0;
  private bloomChecks = 0;
  private bloomTrueNegatives = 0;
  private bloomFalsePositives = 0;
  private totalReadSSTablesChecked = 0;
  private tombstonesDropped = 0;
  private versionsShadowed = 0;

  private lastCompaction: CompactionResult | null = null;
  private lastRecovery: CrashRecoveryReport | null = null;

  constructor(partialConfig: Partial<EngineConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...partialConfig };
    this.wal = new WriteAheadLog();
    this.activeMemtable = new SkipListMemTable(this.config.seed);
    this.recordHistoryPoint();
  }

  /** Put a key-value pair into the storage engine. */
  put(key: string, value: string): Entry {
    this.assertNotCrashed();
    this.seq++;
    this.opCount++;
    this.writes++;

    const entry: Entry = {
      key,
      value,
      seq: this.seq,
      type: 'put',
      timestamp: this.opCount,
    };

    const walRec = this.wal.append(entry);
    const bytes = estimateEntryBytes(key, value);
    this.userBytesWritten += bytes;
    this.diskBytesWritten += walRec.byteLength;

    this.activeMemtable.insert(entry);
    this.pushEvent('put', `PUT ${key} = ${value}`, `seq ${entry.seq}`);

    if (this.activeMemtable.size() >= this.config.memtableCapacity) {
      this.flushMemtable();
    } else if (this.opCount % 3 === 0) {
      this.recordHistoryPoint();
    }

    return entry;
  }

  /** Delete a key by inserting an MVCC tombstone marker. */
  delete(key: string): Entry {
    this.assertNotCrashed();
    this.seq++;
    this.opCount++;
    this.deletes++;

    const entry: Entry = {
      key,
      value: null,
      seq: this.seq,
      type: 'delete',
      timestamp: this.opCount,
    };

    const walRec = this.wal.append(entry);
    const bytes = estimateEntryBytes(key, null);
    this.userBytesWritten += bytes;
    this.diskBytesWritten += walRec.byteLength;

    this.activeMemtable.insert(entry);
    this.pushEvent('delete', `DEL ${key} (tombstone)`, `seq ${entry.seq}`);

    if (this.activeMemtable.size() >= this.config.memtableCapacity) {
      this.flushMemtable();
    } else if (this.opCount % 3 === 0) {
      this.recordHistoryPoint();
    }

    return entry;
  }

  /**
   * Point lookup with full step-by-step read path tracing.
   * Optionally supply an MVCC snapshotSeq for time-travel / snapshot reads.
   */
  get(key: string, snapshotSeq?: number): ReadResult {
    this.assertNotCrashed();
    this.opCount++;
    this.reads++;

    const effectiveSeq = snapshotSeq ?? Number.MAX_SAFE_INTEGER;
    const trace: ReadTraceStep[] = [];
    let sstablesChecked = 0;
    let bloomSaved = 0;
    let bloomFalsePositives = 0;
    let latencyUnits = 1;

    // 1. Check active MemTable
    const activeHit = this.activeMemtable.get(key, effectiveSeq);
    if (activeHit !== null) {
      const isTomb = activeHit.type === 'delete';
      trace.push({
        layer: 'memtable',
        outcome: isTomb ? 'tombstone' : 'hit',
        detail: isTomb
          ? `Tombstone hit in active MemTable @ seq ${activeHit.seq}`
          : `Hit "${key}" = "${activeHit.value}" in active MemTable @ seq ${activeHit.seq}`,
      });
      return {
        key,
        found: !isTomb,
        value: isTomb ? null : activeHit.value,
        seq: activeHit.seq,
        tombstone: isTomb,
        snapshotSeq: snapshotSeq ?? null,
        trace,
        sstablesChecked: 0,
        bloomSaved: 0,
        bloomFalsePositives: 0,
        latencyUnits,
      };
    }
    trace.push({
      layer: 'memtable',
      outcome: 'miss-memtable',
      detail: `Not found in active MemTable (${this.activeMemtable.size()} entries)`,
    });

    // 2. Check immutable MemTable queue (newest first)
    for (let i = this.immutableMemtables.length - 1; i >= 0; i--) {
      latencyUnits++;
      const imm = this.immutableMemtables[i];
      const hit = imm.get(key, effectiveSeq);
      if (hit !== null) {
        const isTomb = hit.type === 'delete';
        trace.push({
          layer: 'immutable-memtable',
          outcome: isTomb ? 'tombstone' : 'hit',
          detail: isTomb
            ? `Tombstone hit in immutable MemTable #${i + 1} @ seq ${hit.seq}`
            : `Hit "${key}" = "${hit.value}" in immutable MemTable #${i + 1} @ seq ${hit.seq}`,
        });
        return {
          key,
          found: !isTomb,
          value: isTomb ? null : hit.value,
          seq: hit.seq,
          tombstone: isTomb,
          snapshotSeq: snapshotSeq ?? null,
          trace,
          sstablesChecked: 0,
          bloomSaved: 0,
          bloomFalsePositives: 0,
          latencyUnits,
        };
      }
      trace.push({
        layer: 'immutable-memtable',
        outcome: 'miss-memtable',
        detail: `Not found in immutable MemTable #${i + 1}`,
      });
    }

    // 3. Check SSTable levels
    // L0 (and size-tiered L1+) may have overlapping key ranges, so track the highest
    // visible sequence number across overlapping tables (and across levels for size-tiered).
    let globalBest: Entry | null = null;
    for (let lvl = 0; lvl < this.levels.length; lvl++) {
      const tables = this.levels[lvl];
      if (!tables || tables.length === 0) continue;

      const mayOverlap = lvl === 0 || this.config.strategy === 'size-tiered';
      const order = mayOverlap
        ? [...tables].sort((a, b) => b.maxSeq - a.maxSeq)
        : tables;

      for (const table of order) {
        if (globalBest !== null && table.maxSeq <= globalBest.seq) {
          if (mayOverlap) break;
          continue;
        }
        const res = table.lookup(key, effectiveSeq);
        trace.push(res.trace);
        sstablesChecked++;

        if (res.trace.bloomChecked) {
          this.bloomChecks++;
        }
        if (res.bloomSaved) {
          bloomSaved++;
          this.bloomTrueNegatives++;
          latencyUnits += 0.3;
        }
        if (res.bloomFalsePositive) {
          bloomFalsePositives++;
          this.bloomFalsePositives++;
          this.pushEvent(
            'bloom-fp',
            `Bloom false positive on SST-${table.id} (L${lvl})`,
            `key=${key}`,
          );
        }
        if (res.blocksScanned > 0) {
          latencyUnits += res.blocksScanned * 2;
          this.diskBytesRead += res.blocksScanned * 256;
        }

        if (res.entry !== null) {
          if (globalBest === null || res.entry.seq > globalBest.seq) {
            globalBest = res.entry;
          }
          if (!mayOverlap) break;
        }
      }

      if (globalBest !== null && this.config.strategy === 'leveled') {
        break;
      }
    }

    if (globalBest !== null) {
      this.totalReadSSTablesChecked += sstablesChecked;
      const isTomb = globalBest.type === 'delete';
      return {
        key,
        found: !isTomb,
        value: isTomb ? null : globalBest.value,
        seq: globalBest.seq,
        tombstone: isTomb,
        snapshotSeq: snapshotSeq ?? null,
        trace,
        sstablesChecked,
        bloomSaved,
        bloomFalsePositives,
        latencyUnits: Number(latencyUnits.toFixed(1)),
      };
    }

    this.totalReadSSTablesChecked += sstablesChecked;
    return {
      key,
      found: false,
      value: null,
      seq: null,
      tombstone: false,
      snapshotSeq: snapshotSeq ?? null,
      trace,
      sstablesChecked,
      bloomSaved,
      bloomFalsePositives,
      latencyUnits: Number(latencyUnits.toFixed(1)),
    };
  }

  /** Perform a merged MVCC range scan across MemTables and SSTables for [startKey, endKey]. */
  scan(startKey: string, endKey: string, snapshotSeq?: number): RangeScanResult {
    this.assertNotCrashed();
    this.opCount++;
    this.scans++;

    const effectiveSeq = snapshotSeq ?? Number.MAX_SAFE_INTEGER;
    const collected: Entry[] = [];
    let sstablesTouched = 0;

    collected.push(...this.activeMemtable.rangeScan(startKey, endKey, effectiveSeq));
    for (const imm of this.immutableMemtables) {
      collected.push(...imm.rangeScan(startKey, endKey, effectiveSeq));
    }

    for (const lvl of this.levels) {
      for (const table of lvl) {
        if (table.overlapsRange(startKey, endKey)) {
          sstablesTouched++;
          const rows = table.rangeScan(startKey, endKey);
          for (const e of rows) {
            if (e.seq <= effectiveSeq) collected.push(e);
          }
          this.diskBytesRead += Math.max(1, Math.ceil(rows.length / this.config.blockSize)) * 256;
        }
      }
    }

    collected.sort((a, b) => compareInternalKeys(a.key, a.seq, b.key, b.seq));
    const entries: Array<{ key: string; value: string; seq: number }> = [];
    let lastKey: string | null = null;
    for (const e of collected) {
      if (e.key === lastKey) continue;
      lastKey = e.key;
      if (e.type === 'put' && e.value !== null) {
        entries.push({ key: e.key, value: e.value, seq: e.seq });
      }
    }

    return {
      startKey,
      endKey,
      entries,
      sstablesTouched,
      keysExamined: collected.length,
    };
  }

  /** Freeze the active MemTable, flush it as a new L0 SSTable, and truncate the WAL. */
  flushMemtable(): SSTable | null {
    this.assertNotCrashed();
    if (this.activeMemtable.size() === 0 && this.immutableMemtables.length === 0) {
      return null;
    }

    if (this.activeMemtable.size() > 0) {
      const frozen = this.activeMemtable;
      this.immutableMemtables.push(frozen);
      this.activeMemtable = new SkipListMemTable(this.config.seed + this.flushes + 1);
    }

    const toFlush = this.immutableMemtables.shift()!;
    const entries = toFlush.getAllEntries();
    if (entries.length === 0) return null;

    const table = new SSTable(this.nextTableId++, 0, entries, {
      blockSize: this.config.blockSize,
      bloomBitsPerKey: this.config.bloomBitsPerKey,
      createdAtOp: this.opCount,
      compactionCount: 0,
    });

    if (!this.levels[0]) this.levels[0] = [];
    this.levels[0].push(table);
    this.flushes++;
    this.diskBytesWritten += table.compressedBytes;

    if (table.maxSeq > this.lastFlushedMaxSeq) {
      this.lastFlushedMaxSeq = table.maxSeq;
    }
    this.wal.truncateUpTo(this.lastFlushedMaxSeq);

    this.pushEvent(
      'flush',
      `Flushed MemTable -> SST-${table.id} (L0, ${table.entryCount} entries)`,
      `[${table.minKey}, ${table.maxKey}] · ${table.compressedBytes} B`,
    );

    if (this.config.autoCompaction) {
      let guard = 0;
      while (guard < 8) {
        const res = this.runCompaction(false);
        if (!res) break;
        guard++;
      }
    }

    this.recordHistoryPoint();
    return table;
  }

  /** Execute one compaction step if triggered (or forced). */
  runCompaction(force = false): CompactionResult | null {
    this.assertNotCrashed();
    const plan = selectCompactionPlan(this.levels, this.config, force);
    if (!plan) return null;

    const inputIds = new Set(plan.inputs.map((t) => t.id));
    const oldestSnapshotSeq =
      this.snapshots.length > 0
        ? Math.min(...this.snapshots.map((s) => s.seq))
        : Number.MAX_SAFE_INTEGER;

    // Determine if NO other (non-input) SSTable at sourceLevel, targetLevel, or deeper levels
    // overlaps the compaction span. Only then is it safe to garbage-collect tombstones
    // without resurrecting older shadowed values.
    let spanMin = plan.inputs[0].minKey;
    let spanMax = plan.inputs[0].maxKey;
    for (const t of plan.inputs) {
      if (t.minKey < spanMin) spanMin = t.minKey;
      if (t.maxKey > spanMax) spanMax = t.maxKey;
    }
    let isBottommost = true;
    for (let lvl = plan.sourceLevel; lvl < this.levels.length; lvl++) {
      const hasOtherOverlap = this.levels[lvl]?.some(
        (t) => !inputIds.has(t.id) && t.overlapsRange(spanMin, spanMax),
      );
      if (hasOtherOverlap) {
        isBottommost = false;
        break;
      }
    }

    const bytesRead = plan.inputs.reduce((acc, t) => acc + t.compressedBytes, 0);
    const merged = mergeEntries(plan.inputs, { oldestSnapshotSeq, isBottommost });

    // Remove input SSTables from source and target levels
    this.levels[plan.sourceLevel] = (this.levels[plan.sourceLevel] ?? []).filter(
      (t) => !inputIds.has(t.id),
    );
    while (this.levels.length <= plan.targetLevel) {
      this.levels.push([]);
    }
    if (plan.targetLevel !== plan.sourceLevel) {
      this.levels[plan.targetLevel] = this.levels[plan.targetLevel].filter(
        (t) => !inputIds.has(t.id),
      );
    }

    // Partition merged entries into target-level SSTable chunks (preserving key order)
    const maxChunk = Math.max(
      this.config.baseLevelCapacity,
      Math.floor(this.config.baseLevelCapacity * (1 + plan.targetLevel * 0.25)),
    );
    const newTables: SSTable[] = [];
    const maxInputCompCount = Math.max(...plan.inputs.map((t) => t.compactionCount), 0);

    for (let i = 0; i < merged.entries.length; i += maxChunk) {
      const slice = merged.entries.slice(i, i + maxChunk);
      const sst = new SSTable(this.nextTableId++, plan.targetLevel, slice, {
        blockSize: this.config.blockSize,
        bloomBitsPerKey: this.config.bloomBitsPerKey,
        createdAtOp: this.opCount,
        compactionCount: maxInputCompCount + 1,
      });
      newTables.push(sst);
    }

    // Insert new SSTables and keep target level sorted by minKey
    this.levels[plan.targetLevel].push(...newTables);
    this.levels[plan.targetLevel].sort((a, b) =>
      a.minKey < b.minKey ? -1 : a.minKey > b.minKey ? 1 : a.id - b.id,
    );

    const bytesWritten = newTables.reduce((acc, t) => acc + t.compressedBytes, 0);
    this.diskBytesRead += bytesRead;
    this.diskBytesWritten += bytesWritten;
    this.tombstonesDropped += merged.tombstonesDropped;
    this.versionsShadowed += merged.versionsShadowed;
    this.compactions++;

    const result: CompactionResult = {
      id: this.nextCompactionId++,
      strategy: this.config.strategy,
      sourceLevel: plan.sourceLevel,
      targetLevel: plan.targetLevel,
      inputTableIds: plan.inputs.map((t) => t.id),
      outputTableIds: newTables.map((t) => t.id),
      inputEntries: merged.inputEntries,
      outputEntries: merged.entries.length,
      bytesRead,
      bytesWritten,
      tombstonesDropped: merged.tombstonesDropped,
      versionsShadowed: merged.versionsShadowed,
    };
    this.lastCompaction = result;

    this.pushEvent(
      'compaction',
      `Compacted L${plan.sourceLevel} -> L${plan.targetLevel} (${plan.inputs.length} -> ${newTables.length} SSTs)`,
      `dropped ${merged.versionsShadowed} shadowed, ${merged.tombstonesDropped} tombstones`,
    );

    this.recordHistoryPoint();
    return result;
  }

  /** Create a named MVCC read snapshot pinned at the current sequence number. */
  createSnapshot(label?: string): MVCCSnapshot {
    const snap: MVCCSnapshot = {
      id: this.nextSnapshotId++,
      label: label ?? `S${this.nextSnapshotId - 1}`,
      seq: this.seq,
      createdAtOp: this.opCount,
    };
    this.snapshots.push(snap);
    this.pushEvent('snapshot', `Created MVCC snapshot ${snap.label}`, `seq ${snap.seq}`);
    return snap;
  }

  /** Release an MVCC snapshot, allowing compaction to reclaim shadowed versions. */
  releaseSnapshot(id: number): boolean {
    const before = this.snapshots.length;
    this.snapshots = this.snapshots.filter((s) => s.id !== id);
    return this.snapshots.length < before;
  }

  /**
   * Simulate an abrupt power failure:
   * Wipes in-memory active & immutable MemTables while leaving durable WAL & SSTables intact.
   */
  simulateCrash(corruptTail = false): {
    lostMemtableEntries: number;
    lostImmutableEntries: number;
  } {
    const lostMemtableEntries = this.activeMemtable.size();
    const lostImmutableEntries = this.immutableMemtables.reduce(
      (acc, m) => acc + m.size(),
      0,
    );

    if (corruptTail) {
      this.wal.corruptTail();
    }

    this.activeMemtable.clear();
    this.immutableMemtables = [];
    this.crashed = true;

    this.pushEvent(
      'crash',
      `CRASH! Lost ${lostMemtableEntries + lostImmutableEntries} in-memory entries`,
      corruptTail ? 'Tail WAL record corrupted (torn write)' : 'WAL intact — ready to recover',
    );
    return { lostMemtableEntries, lostImmutableEntries };
  }

  /** Replay the durable Write-Ahead Log to rebuild the MemTable after a crash. */
  recoverFromWAL(): CrashRecoveryReport {
    const replay = this.wal.replay(this.lastFlushedMaxSeq);
    this.activeMemtable = new SkipListMemTable(this.config.seed);

    for (const entry of replay.recovered) {
      this.activeMemtable.insert(entry);
      if (entry.seq > this.seq) this.seq = entry.seq;
    }

    this.crashed = false;
    const report: CrashRecoveryReport = {
      lostMemtableEntries: 0,
      lostImmutableEntries: 0,
      walRecordsScanned: replay.scanned,
      recoveredEntries: replay.recovered.length,
      corruptedRecordsSkipped: replay.corruptedSkipped,
      dataLossCount: replay.corruptedSkipped,
    };
    this.lastRecovery = report;

    this.pushEvent(
      'recovery',
      `Recovered ${report.recoveredEntries} entries from WAL`,
      report.corruptedRecordsSkipped > 0
        ? `Skipped ${report.corruptedRecordsSkipped} corrupted CRC32 tail record(s)`
        : 'All CRC32 checksums verified clean',
    );
    return report;
  }

  /** Update engine configuration dynamically. */
  updateConfig(partial: Partial<EngineConfig>): void {
    this.config = { ...this.config, ...partial };
    this.pushEvent(
      'config',
      `Config updated: ${this.config.strategy}, bloom=${this.config.bloomBitsPerKey}b/k, mem=${this.config.memtableCapacity}`,
    );
  }

  /** Reset the engine to a clean empty state. */
  reset(partialConfig?: Partial<EngineConfig>): void {
    if (partialConfig) {
      this.config = { ...this.config, ...partialConfig };
    }
    this.wal.clear();
    this.activeMemtable = new SkipListMemTable(this.config.seed);
    this.immutableMemtables = [];
    this.levels = [[]];
    this.snapshots = [];
    this.events = [];
    this.history = [];
    this.seq = 0;
    this.opCount = 0;
    this.nextTableId = 1;
    this.nextCompactionId = 1;
    this.nextSnapshotId = 1;
    this.nextEventId = 1;
    this.lastFlushedMaxSeq = 0;
    this.crashed = false;
    this.writes = 0;
    this.deletes = 0;
    this.reads = 0;
    this.scans = 0;
    this.flushes = 0;
    this.compactions = 0;
    this.userBytesWritten = 0;
    this.diskBytesWritten = 0;
    this.diskBytesRead = 0;
    this.bloomChecks = 0;
    this.bloomTrueNegatives = 0;
    this.bloomFalsePositives = 0;
    this.totalReadSSTablesChecked = 0;
    this.tombstonesDropped = 0;
    this.versionsShadowed = 0;
    this.lastCompaction = null;
    this.lastRecovery = null;
    this.recordHistoryPoint();
  }

  /** Export a specific SSTable's full details (blocks, entries, Bloom bit array). */
  inspectSSTable(id: number): SSTable | null {
    for (const lvl of this.levels) {
      for (const t of lvl) {
        if (t.id === id) return t;
      }
    }
    return null;
  }

  /** Compute live logical keys and bytes (ground truth across engine layers). */
  computeLiveState(): { liveKeys: number; liveLogicalBytes: number } {
    const all: Entry[] = [...this.activeMemtable.getAllEntries()];
    for (const imm of this.immutableMemtables) {
      all.push(...imm.getAllEntries());
    }
    for (const lvl of this.levels) {
      for (const t of lvl) {
        all.push(...t.getAllEntries());
      }
    }
    all.sort((a, b) => compareInternalKeys(a.key, a.seq, b.key, b.seq));
    let liveKeys = 0;
    let liveLogicalBytes = 0;
    let lastKey: string | null = null;
    for (const e of all) {
      if (e.key === lastKey) continue;
      lastKey = e.key;
      if (e.type === 'put' && e.value !== null) {
        liveKeys++;
        liveLogicalBytes += estimateEntryBytes(e.key, e.value);
      }
    }
    return { liveKeys, liveLogicalBytes };
  }

  /** Compute current RUM amplification metrics and per-level stats. */
  getMetrics(): EngineMetrics {
    const { liveKeys, liveLogicalBytes } = this.computeLiveState();
    let totalSSTables = 0;
    let sstableBytes = 0;

    const levelStats: LevelStats[] = this.levels.map((tables, level) => {
      totalSSTables += tables.length;
      const rawBytes = tables.reduce((acc, t) => acc + t.rawBytes, 0);
      const compressedBytes = tables.reduce((acc, t) => acc + t.compressedBytes, 0);
      const entryCount = tables.reduce((acc, t) => acc + t.entryCount, 0);
      const tombstoneCount = tables.reduce((acc, t) => acc + t.tombstoneCount, 0);
      sstableBytes += compressedBytes;

      return {
        level,
        tableCount: tables.length,
        entryCount,
        tombstoneCount,
        rawBytes,
        compressedBytes,
        capacityBytes: getLevelEntryCapacity(level, this.config) * 32,
        overlapPairs: countOverlapPairs(tables),
      };
    });

    const walStats = this.wal.getStats();
    const totalStoredBytes = sstableBytes + this.activeMemtable.getByteSize();

    const writeAmplification =
      this.userBytesWritten > 0 ? this.diskBytesWritten / this.userBytesWritten : 1;
    const readAmplification =
      this.reads > 0 ? this.totalReadSSTablesChecked / this.reads : 0;
    const spaceAmplification =
      liveLogicalBytes > 0 ? Math.max(1, totalStoredBytes / liveLogicalBytes) : 1;
    const bloomEfficiency =
      this.bloomChecks > 0 ? (this.bloomTrueNegatives / this.bloomChecks) * 100 : 100;

    return {
      totalOps: this.opCount,
      writes: this.writes,
      deletes: this.deletes,
      reads: this.reads,
      scans: this.scans,
      flushes: this.flushes,
      compactions: this.compactions,
      walRecords: walStats.recordCount,
      walBytesWritten: walStats.byteSize,
      userBytesWritten: this.userBytesWritten,
      diskBytesWritten: this.diskBytesWritten,
      diskBytesRead: this.diskBytesRead,
      liveLogicalBytes,
      totalStoredBytes,
      writeAmplification: Number(writeAmplification.toFixed(2)),
      readAmplification: Number(readAmplification.toFixed(2)),
      spaceAmplification: Number(spaceAmplification.toFixed(2)),
      bloomChecks: this.bloomChecks,
      bloomTrueNegatives: this.bloomTrueNegatives,
      bloomFalsePositives: this.bloomFalsePositives,
      bloomEfficiency: Number(bloomEfficiency.toFixed(1)),
      tombstonesDropped: this.tombstonesDropped,
      versionsShadowed: this.versionsShadowed,
      liveKeys,
      totalSSTables,
      levels: levelStats,
    };
  }

  /** Export an immutable state snapshot suitable for React rendering or CLI inspection. */
  getStateSnapshot(): EngineStateSnapshot {
    return {
      config: { ...this.config },
      seq: this.seq,
      opCount: this.opCount,
      crashed: this.crashed,
      wal: this.wal.getStats(),
      activeMemtable: this.activeMemtable.toNodeViews(),
      immutableMemtables: this.immutableMemtables.map((m) => m.toNodeViews()),
      levels: this.levels.map((lvl) => lvl.map((t) => t.getSummary())),
      snapshots: [...this.snapshots],
      metrics: this.getMetrics(),
      history: [...this.history],
      events: [...this.events],
      lastCompaction: this.lastCompaction,
      lastRecovery: this.lastRecovery,
    };
  }

  isCrashed(): boolean {
    return this.crashed;
  }

  getConfig(): EngineConfig {
    return { ...this.config };
  }

  private assertNotCrashed(): void {
    if (this.crashed) {
      throw new Error('Engine is in crashed state. Call recoverFromWAL() first.');
    }
  }

  private pushEvent(kind: EventKind, message: string, detail?: string): void {
    this.events.unshift({
      id: this.nextEventId++,
      op: this.opCount,
      kind,
      message,
      detail,
    });
    if (this.events.length > this.config.maxEventLog) {
      this.events.length = this.config.maxEventLog;
    }
  }

  private recordHistoryPoint(): void {
    const m = this.getMetrics();
    this.history.push({
      op: this.opCount,
      writeAmp: m.writeAmplification,
      readAmp: m.readAmplification,
      spaceAmp: m.spaceAmplification,
      bloomEfficiency: m.bloomEfficiency,
      totalSSTables: m.totalSSTables,
      liveKeys: m.liveKeys,
      diskBytes: m.totalStoredBytes,
    });
    if (this.history.length > 80) {
      this.history.shift();
    }
  }
}
