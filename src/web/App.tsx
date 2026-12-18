/**
 * LSMForge Interactive Storage Engine Workbench
 * SPDX-License-Identifier: GPL-3.0-only
 */

import {
  Activity,
  AlertTriangle,
  BookOpen,
  Camera,
  Database,
  HardDrive,
  Layers,
  Pause,
  Play,
  RotateCcw,
  Search,
  ShieldCheck,
  Sliders,
  StepForward,
  Trash2,
  Zap,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  formatBytes,
  LSMEngine,
  WORKLOAD_METADATA,
  WorkloadGenerator,
  type CompactionStrategy,
  type EngineStateSnapshot,
  type RangeScanResult,
  type ReadResult,
  type SSTable,
  type WorkloadType,
} from '../engine/index.ts';
import { KeyRangeMap } from './components/KeyRangeMap.tsx';
import { SparklineChart } from './components/SparklineChart.tsx';
import { SSTableInspectorModal } from './components/SSTableInspectorModal.tsx';

type Tab = 'workbench' | 'analytics' | 'guide';

function createPrewarmedEngine(): { engine: LSMEngine; gen: WorkloadGenerator } {
  const engine = new LSMEngine({
    strategy: 'leveled',
    memtableCapacity: 10,
    l0CompactionTrigger: 4,
    baseLevelCapacity: 20,
    levelSizeRatio: 2,
    bloomBitsPerKey: 10,
    seed: 42,
  });
  const gen = new WorkloadGenerator(2026, 120);
  // Seed initial data so the workbench opens with a rich, alive LSM-Tree immediately
  for (let i = 0; i < 68; i++) {
    const op = gen.next('mixed-ycsb');
    if (op.kind === 'put') engine.put(op.key, op.value);
    else if (op.kind === 'delete') engine.delete(op.key);
    else if (op.kind === 'get') engine.get(op.key);
    else engine.scan(op.startKey, op.endKey);
  }
  return { engine, gen };
}

export const App: React.FC = () => {
  const engineRef = useRef<LSMEngine | null>(null);
  const genRef = useRef<WorkloadGenerator | null>(null);

  if (!engineRef.current || !genRef.current) {
    const created = createPrewarmedEngine();
    engineRef.current = created.engine;
    genRef.current = created.gen;
  }

  const [snap, setSnap] = useState<EngineStateSnapshot>(() =>
    engineRef.current!.getStateSnapshot(),
  );
  const [tab, setTab] = useState<Tab>('workbench');
  const [workload, setWorkload] = useState<WorkloadType>('mixed-ycsb');
  const [running, setRunning] = useState(false);
  const [speedMs, setSpeedMs] = useState(260);
  const [selectedSSTable, setSelectedSSTable] = useState<SSTable | null>(null);

  // Manual command inputs
  const [keyInput, setKeyInput] = useState('k:0042');
  const [valInput, setValInput] = useState('custom_v1');
  const [scanEndInput, setScanEndInput] = useState('k:0060');
  const [selectedSnapshotSeq, setSelectedSnapshotSeq] = useState<string>('latest');
  const [corruptTailOnCrash, setCorruptTailOnCrash] = useState(true);
  const [lastRead, setLastRead] = useState<ReadResult | null>(() =>
    engineRef.current!.get('k:0999'),
  );
  const [lastScan, setLastScan] = useState<RangeScanResult | null>(null);
  const [eventFilter, setEventFilter] = useState<string>('all');

  const sync = useCallback(() => {
    setSnap(engineRef.current!.getStateSnapshot());
  }, []);

  const stepWorkload = useCallback(() => {
    const eng = engineRef.current!;
    if (eng.isCrashed()) {
      setRunning(false);
      return;
    }
    const op = genRef.current!.next(workload);
    if (op.kind === 'put') eng.put(op.key, op.value);
    else if (op.kind === 'delete') eng.delete(op.key);
    else if (op.kind === 'get') setLastRead(eng.get(op.key));
    else setLastScan(eng.scan(op.startKey, op.endKey));
    sync();
  }, [workload, sync]);

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(stepWorkload, speedMs);
    return () => window.clearInterval(id);
  }, [running, speedMs, stepWorkload]);

  const handleStrategyChange = (strategy: CompactionStrategy) => {
    engineRef.current!.updateConfig({ strategy });
    sync();
  };

  const handleReset = () => {
    setRunning(false);
    const created = createPrewarmedEngine();
    engineRef.current = created.engine;
    genRef.current = created.gen;
    setSelectedSSTable(null);
    setLastScan(null);
    setLastRead(engineRef.current.get('k:0999'));
    setSelectedSnapshotSeq('latest');
    sync();
  };

  const handleClearEmpty = () => {
    setRunning(false);
    engineRef.current!.reset();
    setSelectedSSTable(null);
    setLastScan(null);
    setLastRead(null);
    setSelectedSnapshotSeq('latest');
    sync();
  };

  const handlePut = () => {
    if (!keyInput.trim() || engineRef.current!.isCrashed()) return;
    engineRef.current!.put(keyInput.trim(), valInput);
    sync();
  };

  const handleDelete = () => {
    if (!keyInput.trim() || engineRef.current!.isCrashed()) return;
    engineRef.current!.delete(keyInput.trim());
    sync();
  };

  const handleGet = () => {
    if (!keyInput.trim() || engineRef.current!.isCrashed()) return;
    const snapSeq =
      selectedSnapshotSeq === 'latest' ? undefined : Number(selectedSnapshotSeq);
    setLastRead(engineRef.current!.get(keyInput.trim(), snapSeq));
    setLastScan(null);
    sync();
  };

  const handleScan = () => {
    if (!keyInput.trim() || !scanEndInput.trim() || engineRef.current!.isCrashed()) return;
    const snapSeq =
      selectedSnapshotSeq === 'latest' ? undefined : Number(selectedSnapshotSeq);
    setLastScan(
      engineRef.current!.scan(keyInput.trim(), scanEndInput.trim(), snapSeq),
    );
    sync();
  };

  const handleFlush = () => {
    if (engineRef.current!.isCrashed()) return;
    engineRef.current!.flushMemtable();
    sync();
  };

  const handleCompact = () => {
    if (engineRef.current!.isCrashed()) return;
    engineRef.current!.runCompaction(true);
    sync();
  };

  const handleCreateSnapshot = () => {
    engineRef.current!.createSnapshot();
    sync();
  };

  const handleReleaseSnapshot = (id: number) => {
    engineRef.current!.releaseSnapshot(id);
    if (selectedSnapshotSeq !== 'latest') {
      const stillExists = engineRef.current!
        .getStateSnapshot()
        .snapshots.some((s) => String(s.seq) === selectedSnapshotSeq);
      if (!stillExists) setSelectedSnapshotSeq('latest');
    }
    sync();
  };

  const handleCrash = () => {
    setRunning(false);
    engineRef.current!.simulateCrash(corruptTailOnCrash);
    sync();
  };

  const handleRecover = () => {
    engineRef.current!.recoverFromWAL();
    sync();
  };

  const handleSelectSSTable = (id: number) => {
    const sst = engineRef.current!.inspectSSTable(id);
    if (sst) setSelectedSSTable(sst);
  };

  const m = snap.metrics;
  const memPct = Math.min(
    100,
    Math.round((snap.activeMemtable.length / Math.max(1, snap.config.memtableCapacity)) * 100),
  );
  const filteredEvents =
    eventFilter === 'all'
      ? snap.events
      : snap.events.filter((e) => e.kind === eventFilter);

  return (
    <div className="app-shell">
      {/* Header Bar */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Database size={18} />
          </div>
          <div>
            <div className="brand-title">
              LSMForge
              <span className={`status-pill ${snap.crashed ? 'crashed' : 'ok'}`}>
                {snap.crashed ? 'CRASHED' : 'HEALTHY'}
              </span>
            </div>
            <div className="brand-sub">
              Interactive LSM-Tree Storage Engine & Compaction Workbench
            </div>
          </div>
        </div>

        <div className="topbar-controls">
          <div className="segmented" title="Compaction Strategy">
            <button
              className={snap.config.strategy === 'leveled' ? 'active' : ''}
              onClick={() => handleStrategyChange('leveled')}
            >
              Leveled
            </button>
            <button
              className={snap.config.strategy === 'size-tiered' ? 'active' : ''}
              onClick={() => handleStrategyChange('size-tiered')}
            >
              Size-Tiered
            </button>
          </div>

          <select
            value={workload}
            onChange={(e) => setWorkload(e.target.value as WorkloadType)}
            title={WORKLOAD_METADATA[workload].description}
          >
            {(Object.keys(WORKLOAD_METADATA) as WorkloadType[]).map((wk) => (
              <option key={wk} value={wk}>
                {WORKLOAD_METADATA[wk].label}
              </option>
            ))}
          </select>

          <button
            className="btn btn-primary"
            onClick={() => setRunning((r) => !r)}
            disabled={snap.crashed}
          >
            {running ? <Pause size={13} /> : <Play size={13} />}
            {running ? 'Pause' : 'Run'}
          </button>

          <button className="btn" onClick={stepWorkload} disabled={snap.crashed}>
            <StepForward size={13} /> Step
          </button>

          <button className="btn" onClick={handleReset} title="Reset to pre-warmed demo">
            <RotateCcw size={13} /> Demo
          </button>

          <button className="btn" onClick={handleClearEmpty} title="Clear to empty DB">
            <Trash2 size={13} /> Clear
          </button>
        </div>
      </header>

      {/* Crash Banner */}
      {snap.crashed && (
        <div className="crash-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <AlertTriangle size={18} color="var(--rose)" />
            <div>
              <strong>Simulated power loss active.</strong> Active and immutable MemTables were
              wiped from RAM. Replay the durable Write-Ahead Log to restore committed entries.
            </div>
          </div>
          <button className="btn btn-success" onClick={handleRecover}>
            <Zap size={13} /> Replay WAL & Recover
          </button>
        </div>
      )}

      {/* KPI Cards */}
      <section className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">
            <span>Write Amplification (WA)</span>
            <HardDrive size={13} color="var(--cyan)" />
          </div>
          <div className="kpi-value" style={{ color: 'var(--cyan)' }}>
            {m.writeAmplification.toFixed(2)}x
          </div>
          <div className="kpi-sub">
            {formatBytes(m.diskBytesWritten)} disk / {formatBytes(m.userBytesWritten)} user
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Read Amplification (RA)</span>
            <Search size={13} color="var(--amber)" />
          </div>
          <div className="kpi-value" style={{ color: 'var(--amber)' }}>
            {m.readAmplification.toFixed(2)}
          </div>
          <div className="kpi-sub">
            SSTables checked / point read ({m.reads} reads)
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Space Amplification (SA)</span>
            <Layers size={13} color="var(--violet)" />
          </div>
          <div className="kpi-value" style={{ color: 'var(--violet)' }}>
            {m.spaceAmplification.toFixed(2)}x
          </div>
          <div className="kpi-sub">
            {m.liveKeys} live keys · {m.totalSSTables} SSTs · {formatBytes(m.totalStoredBytes)}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Bloom Filter Efficiency</span>
            <ShieldCheck size={13} color="var(--emerald)" />
          </div>
          <div className="kpi-value" style={{ color: 'var(--emerald)' }}>
            {m.bloomEfficiency.toFixed(1)}%
          </div>
          <div className="kpi-sub">
            {m.bloomTrueNegatives} skipped · {m.bloomFalsePositives} FP ({snap.config.bloomBitsPerKey} b/k)
          </div>
        </div>
      </section>

      {/* Navigation Tabs */}
      <nav className="tabs">
        <button
          className={`tab-btn ${tab === 'workbench' ? 'active' : ''}`}
          onClick={() => setTab('workbench')}
        >
          <Database size={14} /> Engine Workbench
        </button>
        <button
          className={`tab-btn ${tab === 'analytics' ? 'active' : ''}`}
          onClick={() => setTab('analytics')}
        >
          <Activity size={14} /> RUM Analytics & Config
        </button>
        <button
          className={`tab-btn ${tab === 'guide' ? 'active' : ''}`}
          onClick={() => setTab('guide')}
        >
          <BookOpen size={14} /> Internals Guide
        </button>
        <div
          className="mono"
          style={{
            marginLeft: 'auto',
            fontSize: 11,
            color: 'var(--text-dim)',
            paddingBottom: 6,
          }}
        >
          seq #{snap.seq} · ops {snap.opCount} · flushes {m.flushes} · compactions {m.compactions}
        </div>
      </nav>

      {/* TAB 1: WORKBENCH */}
      {tab === 'workbench' && (
        <div className="main-grid">
          <div className="stack">
            {/* Memory & Durability Pipeline */}
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">
                  <Zap size={14} color="var(--amber)" />
                  Write Pipeline: WAL → Active SkipList MemTable
                </div>
                <span className="panel-meta">
                  {snap.activeMemtable.length} / {snap.config.memtableCapacity} entries ({memPct}%)
                </span>
              </div>

              <div className="pipeline-grid">
                <div className="wal-box">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11.5,
                      fontWeight: 600,
                    }}
                  >
                    <span>WAL (CRC32)</span>
                    <span className="mono" style={{ color: 'var(--emerald)' }}>
                      {snap.wal.recordCount} rec
                    </span>
                  </div>
                  <div className="wal-meter">
                    <div className="wal-meter-fill" style={{ width: `${memPct}%` }} />
                  </div>
                  <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-dim)' }}>
                    size: {formatBytes(snap.wal.byteSize)}
                  </div>
                  <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-dim)' }}>
                    lastSeq: #{snap.wal.lastSeq}
                  </div>
                  {snap.wal.corruptedCount > 0 && (
                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--rose)' }}>
                      corrupt tail: {snap.wal.corruptedCount}
                    </div>
                  )}
                  <div style={{ marginTop: 'auto', display: 'flex', gap: 5, paddingTop: 4 }}>
                    <button
                      className="btn btn-sm"
                      onClick={handleFlush}
                      disabled={snap.crashed || snap.activeMemtable.length === 0}
                    >
                      Flush
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={handleCompact}
                      disabled={snap.crashed || m.totalSSTables < 2}
                    >
                      Compact
                    </button>
                  </div>
                </div>

                <div className="skiplist-box">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11,
                      color: 'var(--text-muted)',
                      marginBottom: 4,
                    }}
                  >
                    <span>SkipList MemTable (sorted by key ASC, seq DESC)</span>
                    <span className="mono">towers = probabilistic height</span>
                  </div>
                  {snap.activeMemtable.length === 0 ? (
                    <div
                      style={{
                        color: 'var(--text-dim)',
                        fontSize: 11.5,
                        padding: '22px 0',
                        textAlign: 'center',
                      }}
                    >
                      MemTable empty — writes append to WAL first, then insert here.
                    </div>
                  ) : (
                    <div className="skiplist-nodes">
                      {snap.activeMemtable.map((node) => (
                        <div
                          key={`${node.key}-${node.seq}`}
                          className="skip-node"
                          title={`${node.key} = ${node.type === 'delete' ? 'TOMBSTONE' : node.value} @ seq #${node.seq} (height ${node.height})`}
                        >
                          <div className="skip-tower">
                            {Array.from({ length: Math.min(6, node.height) }).map((_, i) => (
                              <div
                                key={i}
                                className={`skip-cell ${
                                  node.type === 'delete' ? 'tombstone' : ''
                                }`}
                              />
                            ))}
                          </div>
                          <div
                            className={`skip-key ${
                              node.type === 'delete' ? 'tombstone' : ''
                            }`}
                          >
                            {node.key}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Disk Levels Key-Range Map */}
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">
                  <Layers size={14} color="var(--cyan)" />
                  On-Disk SSTable Levels ({snap.config.strategy})
                </div>
                <span className="panel-meta">
                  click any SSTable to inspect Bloom filter & data blocks
                </span>
              </div>
              <KeyRangeMap
                levels={snap.levels}
                levelStats={m.levels}
                onSelectTable={handleSelectSSTable}
              />
              {snap.lastCompaction && (
                <div
                  className="mono"
                  style={{
                    marginTop: 10,
                    padding: '6px 10px',
                    borderRadius: 6,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border)',
                    fontSize: 11,
                    color: 'var(--text-muted)',
                  }}
                >
                  Last compaction #{snap.lastCompaction.id}: L{snap.lastCompaction.sourceLevel} → L
                  {snap.lastCompaction.targetLevel} ({snap.lastCompaction.inputEntries} →{' '}
                  {snap.lastCompaction.outputEntries} entries, dropped{' '}
                  <span style={{ color: 'var(--violet)' }}>
                    {snap.lastCompaction.versionsShadowed} shadowed
                  </span>
                  ,{' '}
                  <span style={{ color: 'var(--rose)' }}>
                    {snap.lastCompaction.tombstonesDropped} tombstones
                  </span>
                  )
                </div>
              )}
            </div>

            {/* Event Log */}
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">
                  <Activity size={14} color="var(--violet)" />
                  Engine Event Log
                </div>
                <select
                  value={eventFilter}
                  onChange={(e) => setEventFilter(e.target.value)}
                  style={{ fontSize: 11, padding: '3px 6px' }}
                >
                  <option value="all">all events</option>
                  <option value="flush">flushes</option>
                  <option value="compaction">compactions</option>
                  <option value="bloom-fp">bloom FPs</option>
                  <option value="snapshot">snapshots</option>
                  <option value="crash">crash/recovery</option>
                </select>
              </div>
              <div className="event-log">
                {filteredEvents.slice(0, 40).map((ev) => (
                  <div key={ev.id} className="event-row">
                    <span style={{ color: 'var(--text-dim)' }}>#{ev.op}</span>
                    <span className={`event-kind ${ev.kind}`}>{ev.kind}</span>
                    <span style={{ color: 'var(--text)' }}>
                      {ev.message}
                      {ev.detail && (
                        <span style={{ color: 'var(--text-dim)', marginLeft: 8 }}>
                          ({ev.detail})
                        </span>
                      )}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Right Column: Interactive Console + Read Tracer + Crash Sim */}
          <div className="stack">
            {/* Operations & Read Path Tracer */}
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">
                  <Search size={14} color="var(--emerald)" />
                  KV Console & Read-Path Tracer
                </div>
                <select
                  value={selectedSnapshotSeq}
                  onChange={(e) => setSelectedSnapshotSeq(e.target.value)}
                  style={{ fontSize: 11, padding: '3px 6px' }}
                  title="Read using an MVCC snapshot"
                >
                  <option value="latest">READ: latest</option>
                  {snap.snapshots.map((s) => (
                    <option key={s.id} value={String(s.seq)}>
                      {s.label} (seq {s.seq})
                    </option>
                  ))}
                </select>
              </div>

              <div className="op-row">
                <input
                  type="text"
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder="key (e.g. k:0042)"
                  style={{ width: 120 }}
                />
                <input
                  type="text"
                  value={valInput}
                  onChange={(e) => setValInput(e.target.value)}
                  placeholder="value"
                  style={{ flex: 1, minWidth: 100 }}
                />
              </div>

              <div className="op-row">
                <button
                  className="btn btn-primary btn-sm"
                  onClick={handlePut}
                  disabled={snap.crashed}
                >
                  PUT
                </button>
                <button className="btn btn-sm" onClick={handleGet} disabled={snap.crashed}>
                  GET
                </button>
                <button
                  className="btn btn-danger btn-sm"
                  onClick={handleDelete}
                  disabled={snap.crashed}
                >
                  DELETE
                </button>
                <input
                  type="text"
                  value={scanEndInput}
                  onChange={(e) => setScanEndInput(e.target.value)}
                  placeholder="end key"
                  style={{ width: 88, marginLeft: 'auto' }}
                />
                <button className="btn btn-sm" onClick={handleScan} disabled={snap.crashed}>
                  SCAN
                </button>
              </div>

              {lastScan && (
                <div
                  className="mono"
                  style={{
                    marginTop: 8,
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border)',
                    fontSize: 11,
                  }}
                >
                  <div style={{ color: 'var(--cyan)', marginBottom: 4 }}>
                    SCAN [{lastScan.startKey} .. {lastScan.endKey}] → {lastScan.entries.length}{' '}
                    live keys ({lastScan.sstablesTouched} SSTables touched)
                  </div>
                  <div style={{ maxHeight: 96, overflowY: 'auto', color: 'var(--text-muted)' }}>
                    {lastScan.entries.length === 0
                      ? 'empty range'
                      : lastScan.entries.map((e) => (
                          <div key={e.key}>
                            {e.key} = <span style={{ color: 'var(--emerald)' }}>{e.value}</span>{' '}
                            <span style={{ color: 'var(--text-dim)' }}>#{e.seq}</span>
                          </div>
                        ))}
                  </div>
                </div>
              )}

              {lastRead && (
                <div style={{ marginTop: 10 }}>
                  <div
                    className="mono"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11.5,
                      padding: '7px 10px',
                      borderRadius: 7,
                      background: lastRead.found
                        ? 'var(--emerald-dim)'
                        : lastRead.tombstone
                          ? 'var(--rose-dim)'
                          : 'var(--bg-elevated)',
                      border: `1px solid ${
                        lastRead.found
                          ? 'rgba(52, 211, 153, 0.35)'
                          : lastRead.tombstone
                            ? 'rgba(251, 113, 133, 0.35)'
                            : 'var(--border)'
                      }`,
                    }}
                  >
                    <span>
                      GET("{lastRead.key}") ⇒{' '}
                      <strong>
                        {lastRead.found
                          ? `"${lastRead.value}"`
                          : lastRead.tombstone
                            ? 'TOMBSTONE'
                            : 'NOT FOUND'}
                      </strong>
                    </span>
                    <span style={{ color: 'var(--text-muted)' }}>
                      {lastRead.bloomSaved} skipped · {lastRead.latencyUnits}u
                    </span>
                  </div>

                  <div className="trace-list">
                    {lastRead.trace.map((step, i) => (
                      <div key={i} className={`trace-step ${step.outcome}`}>
                        <span className="trace-tag">
                          {step.layer === 'sstable'
                            ? `L${step.level}·S${step.sstableId}`
                            : step.layer === 'memtable'
                              ? 'MEM'
                              : 'IMM'}
                        </span>
                        <span style={{ color: 'var(--text-muted)' }}>{step.detail}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* MVCC Snapshots */}
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">
                  <Camera size={14} color="var(--violet)" />
                  MVCC Point-in-Time Snapshots
                </div>
                <button
                  className="btn btn-sm"
                  onClick={handleCreateSnapshot}
                  disabled={snap.crashed}
                >
                  + Pin Snapshot
                </button>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                Active snapshots pin historical versions so compaction will not discard keys visible
                to older readers.
              </div>
              <div className="snap-list">
                {snap.snapshots.length === 0 ? (
                  <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                    No active snapshots pinned.
                  </span>
                ) : (
                  snap.snapshots.map((s) => (
                    <span key={s.id} className="snap-pill">
                      {s.label} @ seq {s.seq}
                      <button
                        onClick={() => handleReleaseSnapshot(s.id)}
                        title="Release snapshot"
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>
            </div>

            {/* Crash & WAL Recovery Simulator */}
            <div className="panel">
              <div className="panel-header">
                <div className="panel-title">
                  <AlertTriangle size={14} color="var(--rose)" />
                  Crash & WAL Recovery Simulator
                </div>
              </div>
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 12,
                  color: 'var(--text-muted)',
                  marginBottom: 10,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={corruptTailOnCrash}
                  onChange={(e) => setCorruptTailOnCrash(e.target.checked)}
                />
                Inject torn tail write (CRC32 checksum mismatch)
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className="btn btn-danger"
                  onClick={handleCrash}
                  disabled={snap.crashed}
                  style={{ flex: 1, justifyContent: 'center' }}
                >
                  Simulate Crash
                </button>
                <button
                  className="btn btn-success"
                  onClick={handleRecover}
                  disabled={!snap.crashed}
                  style={{ flex: 1, justifyContent: 'center' }}
                >
                  Recover WAL
                </button>
              </div>
              {snap.lastRecovery && (
                <div
                  className="mono"
                  style={{
                    marginTop: 10,
                    fontSize: 11,
                    color: 'var(--emerald)',
                    background: 'var(--bg-elevated)',
                    padding: '6px 9px',
                    borderRadius: 6,
                    border: '1px solid var(--border)',
                  }}
                >
                  Last recovery: scanned {snap.lastRecovery.walRecordsScanned}, restored{' '}
                  {snap.lastRecovery.recoveredEntries}, skipped{' '}
                  {snap.lastRecovery.corruptedRecordsSkipped} corrupt tail record(s).
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: ANALYTICS & CONFIG */}
      {tab === 'analytics' && (
        <div className="stack">
          <div className="charts-grid">
            <SparklineChart
              title="Write Amplification (WA)"
              subtitle="disk bytes written / user bytes written"
              currentValue={`${m.writeAmplification.toFixed(2)}x`}
              data={snap.history.map((p) => p.writeAmp)}
              color="#22d3ee"
              minFloor={1}
            />
            <SparklineChart
              title="Read Amplification (RA)"
              subtitle="average SSTables checked per point read"
              currentValue={m.readAmplification.toFixed(2)}
              data={snap.history.map((p) => p.readAmp)}
              color="#fbbf24"
            />
            <SparklineChart
              title="Space Amplification (SA)"
              subtitle="total stored bytes / live logical bytes"
              currentValue={`${m.spaceAmplification.toFixed(2)}x`}
              data={snap.history.map((p) => p.spaceAmp)}
              color="#a78bfa"
              minFloor={1}
            />
            <SparklineChart
              title="Bloom Filter Efficiency"
              subtitle="% of negative SSTable lookups avoided"
              currentValue={`${m.bloomEfficiency.toFixed(1)}%`}
              data={snap.history.map((p) => p.bloomEfficiency)}
              color="#34d399"
            />
          </div>

          <div className="panel">
            <div className="panel-header">
              <div className="panel-title">
                <Sliders size={14} color="var(--cyan)" />
                Live Engine Tuning Parameters
              </div>
              <span className="panel-meta">changes apply to subsequent flushes & compactions</span>
            </div>
            <div className="config-grid">
              <div className="slider-field">
                <label>
                  <span>MemTable Capacity</span>
                  <span className="mono">{snap.config.memtableCapacity} entries</span>
                </label>
                <input
                  type="range"
                  min={4}
                  max={32}
                  value={snap.config.memtableCapacity}
                  onChange={(e) => {
                    engineRef.current!.updateConfig({ memtableCapacity: Number(e.target.value) });
                    sync();
                  }}
                />
              </div>

              <div className="slider-field">
                <label>
                  <span>Bloom Bits per Key</span>
                  <span className="mono">{snap.config.bloomBitsPerKey} bits/key</span>
                </label>
                <input
                  type="range"
                  min={2}
                  max={20}
                  value={snap.config.bloomBitsPerKey}
                  onChange={(e) => {
                    engineRef.current!.updateConfig({ bloomBitsPerKey: Number(e.target.value) });
                    sync();
                  }}
                />
              </div>

              <div className="slider-field">
                <label>
                  <span>L0 Compaction Trigger</span>
                  <span className="mono">{snap.config.l0CompactionTrigger} SSTables</span>
                </label>
                <input
                  type="range"
                  min={2}
                  max={8}
                  value={snap.config.l0CompactionTrigger}
                  onChange={(e) => {
                    engineRef.current!.updateConfig({
                      l0CompactionTrigger: Number(e.target.value),
                    });
                    sync();
                  }}
                />
              </div>

              <div className="slider-field">
                <label>
                  <span>Workload Tick Speed</span>
                  <span className="mono">{speedMs} ms / op</span>
                </label>
                <input
                  type="range"
                  min={60}
                  max={900}
                  step={20}
                  value={speedMs}
                  onChange={(e) => setSpeedMs(Number(e.target.value))}
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: INTERNALS GUIDE */}
      {tab === 'guide' && (
        <div className="guide-grid">
          <div className="guide-card">
            <h3>1. The RUM Conjecture</h3>
            <p>
              Every storage engine balances three competing overheads:{' '}
              <strong>Read Overhead (RA)</strong>, <strong>Update/Write Overhead (WA)</strong>, and{' '}
              <strong>Memory/Space Overhead (SA)</strong>. Improving two generally worsens the third.
            </p>
            <p>
              Try switching LSMForge between <strong>Leveled</strong> and{' '}
              <strong>Size-Tiered</strong> compaction under the <em>Random Writes</em> workload to
              watch this exact tradeoff happen live.
            </p>
          </div>
          <div className="guide-card">
            <h3>2. Leveled vs Size-Tiered Compaction</h3>
            <p>
              <strong>Leveled (RocksDB / LevelDB):</strong> Keeps L1+ SSTables sorted and
              non-overlapping. Minimizes Space & Read Amplification at the cost of higher Write
              Amplification from frequent merges.
            </p>
            <p>
              <strong>Size-Tiered (Cassandra / ScyllaDB):</strong> Groups similarly sized SSTables
              and merges them together. Minimizes Write Amplification for write-heavy bursts, but
              allows overlapping key ranges and higher temporary Space Amplification.
            </p>
          </div>
          <div className="guide-card">
            <h3>3. MVCC Keys & Tombstones</h3>
            <p>
              LSM-Trees are append-only, so deletes cannot erase bytes inside immutable SSTables.
              Instead, a <strong>tombstone</strong> marker is written with a higher sequence number.
            </p>
            <p>
              Internal keys are ordered by <code>(userKey ASC, seq DESC)</code> so the newest
              visible version is always encountered first. Tombstones are only garbage-collected at
              the bottommost level when no active MVCC snapshot can see older values.
            </p>
          </div>
          <div className="guide-card">
            <h3>4. Bloom Filters & Prefix Compression</h3>
            <p>
              Each SSTable embeds a Bloom filter using Kirsch-Mitzenmacher double hashing (
              <code>FNV-1a + Murmur3</code>). With 10 bits/key and <code>k=7</code> hashes, the
              theoretical false-positive rate is ~0.8%, eliminating nearly all wasted disk seeks for
              missing keys.
            </p>
            <p>
              Data blocks store keys as <code>(sharedPrefixLen, suffix)</code> pairs, reducing
              on-disk footprint for sorted keys like <code>k:0041, k:0042, k:0043</code>.
            </p>
          </div>
        </div>
      )}

      {/* SSTable Inspector Modal */}
      {selectedSSTable && (
        <SSTableInspectorModal
          table={selectedSSTable}
          onClose={() => setSelectedSSTable(null)}
        />
      )}
    </div>
  );
};
export default App;
