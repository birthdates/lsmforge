/**
 * Interactive SSTable Inspector modal showing:
 * - Bloom Filter bit array heatmap & FPR math
 * - Prefix-compressed data blocks & tombstones
 * - Sequence bounds and compression ratio
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { Layers, ShieldCheck, X } from 'lucide-react';
import React from 'react';
import { formatBytes, type SSTable } from '../../engine/index.ts';

interface SSTableInspectorModalProps {
  table: SSTable;
  onClose: () => void;
}

export const SSTableInspectorModal: React.FC<SSTableInspectorModalProps> = ({
  table,
  onClose,
}) => {
  const bloom = table.bloom.getStats();
  const ratio = table.compressedBytes > 0 ? table.rawBytes / table.compressedBytes : 1;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="panel-header" style={{ marginBottom: 14 }}>
          <div className="panel-title" style={{ fontSize: 15 }}>
            <Layers size={16} color="var(--cyan)" />
            SST-{table.id} Inspector
            <span
              className="status-pill ok"
              style={{
                background: table.level === 0 ? 'var(--amber-dim)' : 'var(--cyan-dim)',
                color: table.level === 0 ? 'var(--amber)' : 'var(--cyan)',
                borderColor:
                  table.level === 0
                    ? 'rgba(251, 191, 36, 0.35)'
                    : 'rgba(34, 211, 238, 0.35)',
              }}
            >
              Level L{table.level}
            </span>
          </div>
          <button className="btn btn-sm" onClick={onClose} aria-label="Close inspector">
            <X size={14} /> Close
          </button>
        </div>

        {/* Summary Metadata */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
            gap: 8,
            marginBottom: 14,
          }}
        >
          <div className="chart-card">
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)' }}>Key Range</div>
            <div className="mono" style={{ fontSize: 11.5, color: 'var(--cyan)' }}>
              {table.minKey} .. {table.maxKey}
            </div>
          </div>
          <div className="chart-card">
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)' }}>Entries / Tombstones</div>
            <div className="mono" style={{ fontSize: 12 }}>
              {table.entryCount} /{' '}
              <span style={{ color: table.tombstoneCount > 0 ? 'var(--rose)' : 'inherit' }}>
                {table.tombstoneCount}
              </span>
            </div>
          </div>
          <div className="chart-card">
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)' }}>Size (Compressed)</div>
            <div className="mono" style={{ fontSize: 12 }}>
              {formatBytes(table.compressedBytes)}{' '}
              <span style={{ color: 'var(--emerald)' }}>({ratio.toFixed(2)}x)</span>
            </div>
          </div>
          <div className="chart-card">
            <div style={{ fontSize: 10.5, color: 'var(--text-dim)' }}>Seq Range</div>
            <div className="mono" style={{ fontSize: 12 }}>
              #{table.minSeq} – #{table.maxSeq}
            </div>
          </div>
        </div>

        {/* Bloom Filter Bit Array */}
        <div style={{ marginBottom: 14 }}>
          <div className="panel-header" style={{ marginBottom: 6 }}>
            <div className="panel-title" style={{ fontSize: 12.5 }}>
              <ShieldCheck size={14} color="var(--emerald)" />
              Bloom Filter Bit Array
            </div>
            <span className="panel-meta">
              m={bloom.bitCount} bits · k={bloom.hashCount} hashes · n={bloom.itemCount} keys ·
              est. FPR={(bloom.estimatedFpr * 100).toFixed(2)}%
            </span>
          </div>
          <div className="bloom-grid" title="Sampled Bloom filter bit vector">
            {bloom.bitSample.map((bit, i) => (
              <div key={i} className={`bloom-bit ${bit === 1 ? 'on' : ''}`} />
            ))}
          </div>
        </div>

        {/* Prefix-Compressed Data Blocks */}
        <div>
          <div className="panel-header" style={{ marginBottom: 4 }}>
            <div className="panel-title" style={{ fontSize: 12.5 }}>
              Prefix-Compressed Data Blocks ({table.blocks.length})
            </div>
            <span className="panel-meta">
              shared prefix length + suffix encoding
            </span>
          </div>

          {table.blocks.map((block, bi) => (
            <div key={bi} className="block-card">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  marginBottom: 6,
                  fontSize: 11,
                }}
                className="mono"
              >
                <span style={{ color: 'var(--cyan)', fontWeight: 600 }}>
                  Block #{bi} · fence="{block.firstKey}"
                </span>
                <span style={{ color: 'var(--text-dim)' }}>
                  {block.rawBytes}B → {block.compressedBytes}B
                </span>
              </div>
              <div
                className="block-entry"
                style={{ color: 'var(--text-dim)', fontWeight: 600 }}
              >
                <span>prefix</span>
                <span>key</span>
                <span>value</span>
                <span>seq</span>
              </div>
              {block.entries.map((e, ei) => (
                <div key={ei} className="block-entry">
                  <span style={{ color: 'var(--amber)' }}>+{e.sharedPrefixLen}B</span>
                  <span>
                    <span style={{ color: 'var(--text-dim)' }}>
                      {e.fullKey.slice(0, e.sharedPrefixLen)}
                    </span>
                    <span style={{ color: 'var(--text)' }}>{e.suffixKey}</span>
                  </span>
                  <span
                    style={{
                      color: e.type === 'delete' ? 'var(--rose)' : 'var(--emerald)',
                    }}
                  >
                    {e.type === 'delete' ? 'TOMBSTONE' : e.value}
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>#{e.seq}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
