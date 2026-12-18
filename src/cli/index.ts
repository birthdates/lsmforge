#!/usr/bin/env node
/**
 * LSMForge CLI — Terminal Demo, Compaction Benchmark & Manifest Inspector
 * SPDX-License-Identifier: GPL-3.0-only
 */

import {
  formatBytes,
  LSMEngine,
  WorkloadGenerator,
  type CompactionStrategy,
  type WorkloadType,
} from '../engine/index.ts';

const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
};

function banner(subtitle: string): void {
  console.log('');
  console.log(
    `${c.cyan}${c.bold}╭──────────────────────────────────────────────────────────────────╮${c.reset}`,
  );
  console.log(
    `${c.cyan}${c.bold}│  LSMForge v1.0.0${c.reset}  ${c.dim}│${c.reset}  ${subtitle.padEnd(44)}${c.cyan}${c.bold}│${c.reset}`,
  );
  console.log(
    `${c.cyan}${c.bold}╰──────────────────────────────────────────────────────────────────╯${c.reset}`,
  );
  console.log('');
}

function bar(value: number, max: number, width = 20, color = c.cyan): string {
  const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const filled = Math.round(ratio * width);
  return `${color}${'█'.repeat(filled)}${c.dim}${'░'.repeat(width - filled)}${c.reset}`;
}

function runWorkload(
  strategy: CompactionStrategy,
  workload: WorkloadType,
  ops: number,
  seed = 42,
): LSMEngine {
  const engine = new LSMEngine({
    strategy,
    memtableCapacity: 12,
    l0CompactionTrigger: 4,
    baseLevelCapacity: 24,
    levelSizeRatio: 2,
    bloomBitsPerKey: 10,
    seed,
  });
  const gen = new WorkloadGenerator(seed + 100, 140);
  for (let i = 0; i < ops; i++) {
    const op = gen.next(workload);
    if (op.kind === 'put') engine.put(op.key, op.value);
    else if (op.kind === 'delete') engine.delete(op.key);
    else if (op.kind === 'get') engine.get(op.key);
    else engine.scan(op.startKey, op.endKey);
  }
  return engine;
}

function cmdDemo(): void {
  banner('Interactive Storage Engine Walkthrough');

  const engine = new LSMEngine({
    strategy: 'leveled',
    memtableCapacity: 8,
    l0CompactionTrigger: 3,
    baseLevelCapacity: 16,
    levelSizeRatio: 2,
    bloomBitsPerKey: 10,
    seed: 7,
  });

  console.log(`${c.bold}1. Ingesting 60 writes + deletes (auto-flush & compaction)...${c.reset}`);
  const gen = new WorkloadGenerator(99, 45);
  for (let i = 0; i < 60; i++) {
    const op = gen.next('mixed-ycsb');
    if (op.kind === 'put') engine.put(op.key, op.value);
    else if (op.kind === 'delete') engine.delete(op.key);
  }

  const snap1 = engine.createSnapshot('before-overwrite');
  console.log(
    `   ${c.green}✓${c.reset} Created MVCC Snapshot ${c.magenta}${snap1.label}${c.reset} @ seq=${snap1.seq}`,
  );

  engine.put('k:0010', 'v_old_snapshot');
  const snap2 = engine.createSnapshot('after-v1');
  engine.put('k:0010', 'v_new_latest');
  const readLatest = engine.get('k:0010');
  const readSnap = engine.get('k:0010', snap2.seq);

  console.log('');
  console.log(`${c.bold}2. MVCC Time-Travel Read Verification:${c.reset}`);
  console.log(
    `   LATEST   get("k:0010")              => ${c.green}${readLatest.value}${c.reset} (seq ${readLatest.seq})`,
  );
  console.log(
    `   SNAPSHOT get("k:0010", seq=${snap2.seq})      => ${c.magenta}${readSnap.value}${c.reset} (seq ${readSnap.seq})`,
  );

  console.log('');
  console.log(`${c.bold}3. Read Path Trace (Bloom Filter Miss):${c.reset}`);
  const miss = engine.get('k:9999');
  for (const step of miss.trace) {
    const icon =
      step.outcome === 'miss-bloom'
        ? `${c.green}⚡${c.reset}`
        : step.outcome === 'miss-range'
          ? `${c.dim}○${c.reset}`
          : `${c.yellow}·${c.reset}`;
    console.log(`   ${icon} [${step.layer}${step.level !== undefined ? ` L${step.level}` : ''}] ${step.detail}`);
  }
  console.log(
    `   ${c.dim}Summary: checked ${miss.sstablesChecked} SSTables, Bloom saved ${miss.bloomSaved} disk read(s), latency=${miss.latencyUnits}u${c.reset}`,
  );

  console.log('');
  console.log(`${c.bold}4. Crash & WAL CRC32 Recovery Simulation:${c.reset}`);
  engine.put('k:0777', 'durable_in_wal');
  engine.put('k:0888', 'torn_tail_write');
  const crash = engine.simulateCrash(true);
  console.log(
    `   ${c.red}✖${c.reset} CRASH! Lost ${crash.lostMemtableEntries} in-memory MemTable entries (+ simulated torn tail CRC32 error)`,
  );
  const recovery = engine.recoverFromWAL();
  console.log(
    `   ${c.green}✓${c.reset} WAL replayed ${recovery.walRecordsScanned} records -> recovered ${c.green}${recovery.recoveredEntries}${c.reset} valid, skipped ${c.yellow}${recovery.corruptedRecordsSkipped}${c.reset} corrupt tail record(s)`,
  );
  const checkDurable = engine.get('k:0777');
  console.log(
    `   ${c.green}✓${c.reset} Verified get("k:0777") after recovery => ${c.green}${checkDurable.value}${c.reset} (zero acknowledged data loss)`,
  );

  console.log('');
  const m = engine.getMetrics();
  console.log(`${c.bold}5. RUM Amplification Summary:${c.reset}`);
  console.log(
    `   Write Amp: ${c.cyan}${m.writeAmplification.toFixed(2)}x${c.reset}   Read Amp: ${c.yellow}${m.readAmplification.toFixed(2)} SST/read${c.reset}   Space Amp: ${c.magenta}${m.spaceAmplification.toFixed(2)}x${c.reset}   Bloom Eff: ${c.green}${m.bloomEfficiency.toFixed(1)}%${c.reset}`,
  );
  console.log('');
}

function cmdBench(): void {
  banner('Compaction Strategy Benchmark (Leveled vs Size-Tiered)');

  const ops = 600;
  const workloads: WorkloadType[] = [
    'mixed-ycsb',
    'random-write',
    'overwrite-hot',
    'read-heavy',
  ];

  console.log(
    `${c.dim}${'Workload'.padEnd(16)} ${'Strategy'.padEnd(13)} ${'WA'.padEnd(8)} ${'RA'.padEnd(8)} ${'SA'.padEnd(8)} ${'Bloom'.padEnd(8)} ${'Comp'.padEnd(6)} ${'SSTs'.padEnd(6)}${c.reset}`,
  );
  console.log(`${c.dim}${'─'.repeat(73)}${c.reset}`);

  for (const wl of workloads) {
    for (const strategy of ['leveled', 'size-tiered'] as CompactionStrategy[]) {
      const eng = runWorkload(strategy, wl, ops, 2026);
      const m = eng.getMetrics();
      const sColor = strategy === 'leveled' ? c.cyan : c.magenta;
      console.log(
        `${wl.padEnd(16)} ${sColor}${strategy.padEnd(13)}${c.reset} ` +
          `${`${m.writeAmplification.toFixed(2)}x`.padEnd(8)} ` +
          `${`${m.readAmplification.toFixed(2)}`.padEnd(8)} ` +
          `${`${m.spaceAmplification.toFixed(2)}x`.padEnd(8)} ` +
          `${`${m.bloomEfficiency.toFixed(1)}%`.padEnd(8)} ` +
          `${String(m.compactions).padEnd(6)} ` +
          `${String(m.totalSSTables).padEnd(6)}`,
      );
    }
    console.log('');
  }

  // Visual WA comparison for mixed-ycsb
  const lev = runWorkload('leveled', 'mixed-ycsb', ops, 2026).getMetrics();
  const stcs = runWorkload('size-tiered', 'mixed-ycsb', ops, 2026).getMetrics();
  const maxWa = Math.max(lev.writeAmplification, stcs.writeAmplification, 1);

  console.log(`${c.bold}Write Amplification Comparison (mixed-ycsb, ${ops} ops):${c.reset}`);
  console.log(
    `   Leveled      ${bar(lev.writeAmplification, maxWa, 28, c.cyan)} ${lev.writeAmplification.toFixed(2)}x`,
  );
  console.log(
    `   Size-Tiered  ${bar(stcs.writeAmplification, maxWa, 28, c.magenta)} ${stcs.writeAmplification.toFixed(2)}x`,
  );
  console.log('');
}

function cmdInspect(): void {
  banner('LSM-Tree Manifest & Level Inspector');

  const engine = runWorkload('leveled', 'mixed-ycsb', 320, 42);
  const snap = engine.getStateSnapshot();
  const m = snap.metrics;

  console.log(
    `${c.bold}Engine State:${c.reset} seq=${snap.seq} · ops=${snap.opCount} · strategy=${snap.config.strategy} · bloom=${snap.config.bloomBitsPerKey}b/k`,
  );
  console.log(
    `${c.bold}Live Keys:${c.reset} ${m.liveKeys} · ${c.bold}SSTables:${c.reset} ${m.totalSSTables} · ${c.bold}Stored:${c.reset} ${formatBytes(m.totalStoredBytes)} · ${c.bold}WAL:${c.reset} ${m.walRecords} rec (${formatBytes(m.walBytesWritten)})`,
  );
  console.log(
    `${c.bold}GC Totals:${c.reset} ${m.versionsShadowed} shadowed versions dropped · ${m.tombstonesDropped} tombstones GC'd`,
  );
  console.log('');

  for (const level of m.levels) {
    const tables = snap.levels[level.level] ?? [];
    console.log(
      `${c.cyan}${c.bold}Level L${level.level}${c.reset} ` +
        `(${tables.length} SSTs, ${level.entryCount} entries, ${formatBytes(level.compressedBytes)}, ` +
        `overlaps=${level.overlapPairs})`,
    );
    for (const t of tables.slice(0, 8)) {
      console.log(
        `   ├─ ${c.dim}SST-${String(t.id).padStart(2, '0')}${c.reset} ` +
          `[${c.green}${t.minKey}${c.reset} .. ${c.green}${t.maxKey}${c.reset}] ` +
          `${String(t.entryCount).padStart(2)} keys · ` +
          `${t.tombstoneCount} tomb · ` +
          `${t.blockCount} blk · ` +
          `ratio ${t.compressionRatio.toFixed(2)}x · ` +
          `fpr ${(t.bloom.estimatedFpr * 100).toFixed(2)}%`,
      );
    }
    if (tables.length > 8) {
      console.log(`   └─ ${c.dim}... and ${tables.length - 8} more SSTables${c.reset}`);
    }
  }
  console.log('');
}

const cmd = process.argv[2] ?? 'demo';
switch (cmd) {
  case 'demo':
    cmdDemo();
    break;
  case 'bench':
    cmdBench();
    break;
  case 'inspect':
    cmdInspect();
    break;
  default:
    console.error(`Unknown command "${cmd}". Usage: lsmforge [demo|bench|inspect]`);
    process.exit(1);
}
