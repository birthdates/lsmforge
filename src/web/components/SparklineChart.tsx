/**
 * Pure SVG sparkline / area chart for RUM amplification metrics.
 * SPDX-License-Identifier: GPL-3.0-only
 */

import React from 'react';

interface SparklineChartProps {
  title: string;
  currentValue: string;
  subtitle?: string;
  data: number[];
  color: string;
  unit?: string;
  minFloor?: number;
}

export const SparklineChart: React.FC<SparklineChartProps> = ({
  title,
  currentValue,
  subtitle,
  data,
  color,
  minFloor = 0,
}) => {
  const width = 320;
  const height = 84;
  const padX = 6;
  const padY = 8;

  const safeData = data.length >= 2 ? data : [data[0] ?? 0, data[0] ?? 0];
  const minVal = Math.min(minFloor, ...safeData);
  const rawMax = Math.max(...safeData, minVal + 0.5);
  const span = rawMax - minVal || 1;

  const pts = safeData.map((v, i) => {
    const x = padX + (i / (safeData.length - 1)) * (width - padX * 2);
    const y = height - padY - ((v - minVal) / span) * (height - padY * 2);
    return { x, y };
  });

  const linePath = pts
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${height - padY} L ${pts[0].x.toFixed(1)} ${height - padY} Z`;
  const last = pts[pts.length - 1];
  const gradId = `grad-${title.replace(/\s+/g, '-').toLowerCase()}`;

  return (
    <div className="chart-card">
      <div className="chart-head">
        <div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)', fontWeight: 500 }}>
            {title}
          </div>
          {subtitle && (
            <div style={{ fontSize: 10, color: 'var(--text-dim)', fontFamily: 'var(--mono)' }}>
              {subtitle}
            </div>
          )}
        </div>
        <div
          className="mono"
          style={{ fontSize: 15, fontWeight: 700, color }}
        >
          {currentValue}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 84, display: 'block' }}
        preserveAspectRatio="none"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.28} />
            <stop offset="100%" stopColor={color} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <line
          x1={padX}
          y1={height / 2}
          x2={width - padX}
          y2={height / 2}
          stroke="#1e293b"
          strokeDasharray="3 4"
        />
        <path d={areaPath} fill={`url(#${gradId})`} />
        <path d={linePath} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" />
        <circle cx={last.x} cy={last.y} r={3.5} fill={color} />
      </svg>
    </div>
  );
};
