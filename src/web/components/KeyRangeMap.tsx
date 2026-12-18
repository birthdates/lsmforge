/**
 * Horizontal key-range bar visualization across LSM levels (L0, L1, L2...).
 * Clearly shows overlapping SSTables in L0 vs sorted non-overlapping ranges in L1+.
 * SPDX-License-Identifier: GPL-3.0-only
 */

import React from 'react';
import { formatBytes, type LevelStats, type SSTableSummary } from '../../engine/index.ts';

interface KeyRangeMapProps {
  levels: SSTableSummary[][];
  levelStats: LevelStats[];
  onSelectTable: (id: number) => void;
}

function keyToNumeric(key: string): number | null {
  const m = /(\d+)$/.exec(key);
  return m ? parseInt(m[1], 10) : null;
}

export const KeyRangeMap: React.FC<KeyRangeMapProps> = ({
  levels,
  levelStats,
  onSelectTable,
}) => {
  const allTables = levels.flat();

  // Compute global numeric or lexicographic bounds across all SSTables
  const numericVals: number[] = [];
  let allNumeric = allTables.length > 0;
  for (const t of allTables) {
    const a = keyToNumeric(t.minKey);
    const b = keyToNumeric(t.maxKey);
    if (a === null || b === null) {
      allNumeric = false;
      break;
    }
    numericVals.push(a, b);
  }

  const minBound = allNumeric && numericVals.length ? Math.min(...numericVals) : 0;
  const maxBound =
    allNumeric && numericVals.length ? Math.max(...numericVals, minBound + 1) : 1;

  const projectRange = (t: SSTableSummary): { left: number; width: number } => {
    if (!allNumeric) {
      return { left: 4, width: 92 };
    }
    const a = keyToNumeric(t.minKey)!;
    const b = keyToNumeric(t.maxKey)!;
    const span = maxBound - minBound || 1;
    const left = ((a - minBound) / span) * 100;
    const width = Math.max(6, ((b - a) / span) * 100);
    return {
      left: Math.min(94, Math.max(0, left)),
      width: Math.min(100 - Math.min(94, Math.max(0, left)), width),
    };
  };

  if (allTables.length === 0) {
    return (
      <div
        style={{
          padding: '28px 16px',
          textAlign: 'center',
          color: 'var(--text-dim)',
          border: '1px dashed var(--border)',
          borderRadius: 8,
        }}
      >
        No SSTables on disk yet. Insert writes or click <strong>Flush</strong> to create L0 SSTables.
      </div>
    );
  }

  return (
    <div>
      {levels.map((tables, lvl) => {
        const stats = levelStats[lvl];
        const isStacked = lvl === 0 || (stats && stats.overlapPairs > 0);
        return (
          <div key={lvl} className="level-row">
            <div className={`level-badge ${lvl === 0 ? 'l0' : ''}`}>L{lvl}</div>
            <div className={`range-track ${isStacked ? 'stacked' : ''}`}>
              {tables.length === 0 ? (
                <div
                  style={{
                    fontSize: 10.5,
                    color: 'var(--text-dim)',
                    textAlign: 'center',
                    lineHeight: '20px',
                    fontFamily: 'var(--mono)',
                  }}
                >
                  empty
                </div>
              ) : isStacked ? (
                tables.map((t) => {
                  const pos = projectRange(t);
                  return (
                    <div key={t.id} className="sst-lane">
                      <button
                        className={`sst-bar ${lvl === 0 ? 'l0' : ''} ${
                          t.tombstoneCount > 0 ? 'has-tombstone' : ''
                        }`}
                        style={{ left: `${pos.left}%`, width: `${pos.width}%` }}
                        onClick={() => onSelectTable(t.id)}
                        title={`SST-${t.id} [${t.minKey}..${t.maxKey}] • ${t.entryCount} entries • ${t.tombstoneCount} tombstones • click to inspect`}
                      >
                        S{t.id} · {t.entryCount}k
                      </button>
                    </div>
                  );
                })
              ) : (
                <div className="sst-lane">
                  {tables.map((t) => {
                    const pos = projectRange(t);
                    return (
                      <button
                        key={t.id}
                        className={`sst-bar ${t.tombstoneCount > 0 ? 'has-tombstone' : ''}`}
                        style={{ left: `${pos.left}%`, width: `${pos.width}%` }}
                        onClick={() => onSelectTable(t.id)}
                        title={`SST-${t.id} [${t.minKey}..${t.maxKey}] • ${t.entryCount} entries • ${t.tombstoneCount} tombstones • click to inspect`}
                      >
                        S{t.id} · {t.entryCount}k
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="level-stats">
              <div>
                {tables.length} SST · {formatBytes(stats?.compressedBytes ?? 0)}
              </div>
              <div
                style={{
                  color:
                    (stats?.overlapPairs ?? 0) > 0 ? 'var(--amber)' : 'var(--emerald)',
                }}
              >
                {(stats?.overlapPairs ?? 0) > 0
                  ? `${stats.overlapPairs} overlap${stats.overlapPairs > 1 ? 's' : ''}`
                  : 'disjoint'}
              </div>
            </div>
          </div>
        );
      })}
      {allNumeric && (
        <div
          className="mono"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: 10,
            color: 'var(--text-dim)',
            padding: '4px 100px 0 84px',
          }}
        >
          <span>k:{String(minBound).padStart(4, '0')}</span>
          <span>keyspace domain</span>
          <span>k:{String(maxBound).padStart(4, '0')}</span>
        </div>
      )}
    </div>
  );
};
