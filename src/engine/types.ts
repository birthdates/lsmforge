/**
 * Core types and interfaces for the LSMForge storage engine.
 * SPDX-License-Identifier: GPL-3.0-only
 */

export type CompactionStrategy = 'leveled' | 'size-tiered';

export type RecordType = 'put' | 'delete';

export interface Entry {
  key: string;
  value: string | null; // null represents a tombstone (delete marker)
  seq: number;
  type: RecordType;
  timestamp: number;
}

export interface InternalKey {
  userKey: string;
  seq: number;
}

export interface EngineConfig {
  /** Maximum entries before active MemTable is frozen and flushed to L0 */
  memtableCapacity: number;
  /** Number of bits per key allocated in each SSTable Bloom filter */
  bloomBitsPerKey: number;
  /** Maximum number of SSTables in L0 before compaction triggers */
  l0CompactionTrigger: number;
  /** Target number of entries per SSTable at L1+ (used as base size unit) */
  baseLevelCapacity: number;
  /** Multiplier between adjacent levels in leveled compaction */
  levelSizeRatio: number;
  /** Number of similar-sized SSTables to trigger size-tiered compaction */
  sizeTierMinBucket: number;
  /** Entries per data block inside an SSTable */
  blockSize: number;
  /** Compaction strategy */
  strategy: CompactionStrategy;
  /** Enable automatic background compaction on flush */
  autoCompaction: boolean;
  /** Deterministic PRNG seed for skip list levels and workloads */
  seed: number;
  /** Maximum number of retained events in the UI event log */
  maxEventLog: number;
}

export const DEFAULT_CONFIG: EngineConfig = {
  memtableCapacity: 12,
  bloomBitsPerKey: 10,
  l0CompactionTrigger: 4,
  baseLevelCapacity: 24,
  levelSizeRatio: 2,
  sizeTierMinBucket: 4,
  blockSize: 4,
  strategy: 'leveled',
  autoCompaction: true,
  seed: 42,
  maxEventLog: 200,
};

export interface BloomStats {
  bitCount: number;
  hashCount: number;
  itemCount: number;
  bitsPerKey: number;
  estimatedFpr: number;
  /** Compact sample of bits (0/1) for visualization */
  bitSample: number[];
}

export interface DataBlock {
  firstKey: string;
  lastKey: string;
  rawBytes: number;
  compressedBytes: number;
  entries: Array<{
    sharedPrefixLen: number;
    suffixKey: string;
    fullKey: string;
    value: string | null;
    seq: number;
    type: RecordType;
  }>;
}

export interface SSTableSummary {
  id: number;
  level: number;
  minKey: string;
  maxKey: string;
  minSeq: number;
  maxSeq: number;
  entryCount: number;
  tombstoneCount: number;
  rawBytes: number;
  compressedBytes: number;
  compressionRatio: number;
  blockCount: number;
  bloom: BloomStats;
  createdAtOp: number;
  compactionCount: number;
}

export type TraceOutcome =
  | 'hit'
  | 'tombstone'
  | 'miss-range'
  | 'miss-bloom'
  | 'miss-block'
  | 'miss-memtable'
  | 'false-positive';

export interface ReadTraceStep {
  layer: 'memtable' | 'immutable-memtable' | 'sstable';
  level?: number;
  sstableId?: number;
  outcome: TraceOutcome;
  detail: string;
  keyRange?: [string, string];
  bloomChecked?: boolean;
  bloomPositive?: boolean;
  blocksScanned?: number;
}

export interface ReadResult {
  key: string;
  found: boolean;
  value: string | null;
  seq: number | null;
  tombstone: boolean;
  snapshotSeq: number | null;
  trace: ReadTraceStep[];
  sstablesChecked: number;
  bloomSaved: number;
  bloomFalsePositives: number;
  latencyUnits: number;
}

export interface RangeScanResult {
  startKey: string;
  endKey: string;
  entries: Array<{ key: string; value: string; seq: number }>;
  sstablesTouched: number;
  keysExamined: number;
}

export interface CompactionResult {
  id: number;
  strategy: CompactionStrategy;
  sourceLevel: number;
  targetLevel: number;
  inputTableIds: number[];
  outputTableIds: number[];
  inputEntries: number;
  outputEntries: number;
  bytesRead: number;
  bytesWritten: number;
  tombstonesDropped: number;
  versionsShadowed: number;
}

export interface MVCCSnapshot {
  id: number;
  label: string;
  seq: number;
  createdAtOp: number;
}

export type EventKind =
  | 'put'
  | 'delete'
  | 'flush'
  | 'compaction'
  | 'snapshot'
  | 'crash'
  | 'recovery'
  | 'config'
  | 'bloom-fp';

export interface EngineEvent {
  id: number;
  op: number;
  kind: EventKind;
  message: string;
  detail?: string;
}

export interface MetricsPoint {
  op: number;
  writeAmp: number;
  readAmp: number;
  spaceAmp: number;
  bloomEfficiency: number;
  totalSSTables: number;
  liveKeys: number;
  diskBytes: number;
}

export interface LevelStats {
  level: number;
  tableCount: number;
  entryCount: number;
  tombstoneCount: number;
  rawBytes: number;
  compressedBytes: number;
  capacityBytes: number;
  overlapPairs: number;
}

export interface EngineMetrics {
  totalOps: number;
  writes: number;
  deletes: number;
  reads: number;
  scans: number;
  flushes: number;
  compactions: number;
  walRecords: number;
  walBytesWritten: number;
  userBytesWritten: number;
  diskBytesWritten: number;
  diskBytesRead: number;
  liveLogicalBytes: number;
  totalStoredBytes: number;
  writeAmplification: number;
  readAmplification: number;
  spaceAmplification: number;
  bloomChecks: number;
  bloomTrueNegatives: number;
  bloomFalsePositives: number;
  bloomEfficiency: number;
  tombstonesDropped: number;
  versionsShadowed: number;
  liveKeys: number;
  totalSSTables: number;
  levels: LevelStats[];
}

export interface WALStats {
  recordCount: number;
  byteSize: number;
  corruptedCount: number;
  lastSeq: number;
}

export interface CrashRecoveryReport {
  lostMemtableEntries: number;
  lostImmutableEntries: number;
  walRecordsScanned: number;
  recoveredEntries: number;
  corruptedRecordsSkipped: number;
  dataLossCount: number;
}

export interface SkipListNodeView {
  key: string;
  value: string | null;
  seq: number;
  type: RecordType;
  height: number;
}

export type WorkloadType =
  | 'mixed-ycsb'
  | 'random-write'
  | 'sequential-write'
  | 'overwrite-hot'
  | 'delete-storm'
  | 'read-heavy';

export interface EngineStateSnapshot {
  config: EngineConfig;
  seq: number;
  opCount: number;
  crashed: boolean;
  wal: WALStats;
  activeMemtable: SkipListNodeView[];
  immutableMemtables: SkipListNodeView[][];
  levels: SSTableSummary[][];
  snapshots: MVCCSnapshot[];
  metrics: EngineMetrics;
  history: MetricsPoint[];
  events: EngineEvent[];
  lastCompaction: CompactionResult | null;
  lastRecovery: CrashRecoveryReport | null;
}

/** Utility: byte size estimate for a key-value entry */
export function estimateEntryBytes(key: string, value: string | null): number {
  return key.length + (value ? value.length : 0) + 16; // 16-byte header (seq + type + len)
}
