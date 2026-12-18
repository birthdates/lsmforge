/**
 * Deterministic workload generator for interactive simulation and CLI benchmarks.
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { formatKey, SeededRNG } from './hash.ts';
import type { WorkloadType } from './types.ts';

export type WorkloadOp =
  | { kind: 'put'; key: string; value: string }
  | { kind: 'delete'; key: string }
  | { kind: 'get'; key: string }
  | { kind: 'scan'; startKey: string; endKey: string };

const VALUE_PAYLOADS = [
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
  'kilo',
  'lima',
];

export const WORKLOAD_METADATA: Record<
  WorkloadType,
  { label: string; description: string }
> = {
  'mixed-ycsb': {
    label: 'Mixed YCSB',
    description: '45% puts, 35% reads (some misses), 10% deletes, 10% range scans',
  },
  'random-write': {
    label: 'Random Writes',
    description: '85% uniform random puts, 15% reads — stresses L0 overlaps & compaction',
  },
  'sequential-write': {
    label: 'Sequential Writes',
    description: 'Monotonic ascending keys — minimal overlap, best-case write amp',
  },
  'overwrite-hot': {
    label: 'Hot-Key Overwrites',
    description: 'Zipfian skewed overwrites to 30 keys — showcases MVCC shadowing',
  },
  'delete-storm': {
    label: 'Delete Storm',
    description: 'Heavy deletes and tombstones followed by bottommost GC checks',
  },
  'read-heavy': {
    label: 'Read-Heavy (80/20)',
    description: '80% point lookups with misses — maximizes Bloom filter impact',
  },
};

export class WorkloadGenerator {
  private readonly rng: SeededRNG;
  private readonly keyspace: number;
  private seqCounter = 0;

  constructor(seed = 1337, keyspace = 180) {
    this.rng = new SeededRNG(seed);
    this.keyspace = keyspace;
  }

  private randomValue(step: number): string {
    const tag = VALUE_PAYLOADS[this.rng.nextInt(0, VALUE_PAYLOADS.length - 1)];
    return `${tag}_v${step}_${this.rng.nextInt(10, 99)}`;
  }

  next(type: WorkloadType): WorkloadOp {
    this.seqCounter++;
    const r = this.rng.next();

    switch (type) {
      case 'sequential-write': {
        if (r < 0.88) {
          const k = formatKey(this.seqCounter % (this.keyspace * 2));
          return { kind: 'put', key: k, value: this.randomValue(this.seqCounter) };
        }
        const k = formatKey(this.rng.nextInt(0, this.seqCounter));
        return { kind: 'get', key: k };
      }

      case 'random-write': {
        if (r < 0.85) {
          const k = formatKey(this.rng.nextInt(0, this.keyspace));
          return { kind: 'put', key: k, value: this.randomValue(this.seqCounter) };
        }
        const k = formatKey(this.rng.nextInt(0, this.keyspace + 40));
        return { kind: 'get', key: k };
      }

      case 'overwrite-hot': {
        if (r < 0.72) {
          const k = formatKey(this.rng.nextSkewed(30, 1.8));
          return { kind: 'put', key: k, value: this.randomValue(this.seqCounter) };
        }
        if (r < 0.9) {
          const k = formatKey(this.rng.nextSkewed(30, 1.8));
          return { kind: 'get', key: k };
        }
        const k = formatKey(this.rng.nextInt(0, 30));
        return { kind: 'delete', key: k };
      }

      case 'delete-storm': {
        if (r < 0.35) {
          const k = formatKey(this.rng.nextInt(0, 80));
          return { kind: 'put', key: k, value: this.randomValue(this.seqCounter) };
        }
        if (r < 0.78) {
          const k = formatKey(this.rng.nextInt(0, 80));
          return { kind: 'delete', key: k };
        }
        const k = formatKey(this.rng.nextInt(0, 90));
        return { kind: 'get', key: k };
      }

      case 'read-heavy': {
        if (r < 0.16) {
          const k = formatKey(this.rng.nextInt(0, this.keyspace));
          return { kind: 'put', key: k, value: this.randomValue(this.seqCounter) };
        }
        if (r < 0.2) {
          const k = formatKey(this.rng.nextInt(0, this.keyspace));
          return { kind: 'delete', key: k };
        }
        // Include out-of-keyspace misses to exercise Bloom filters
        const miss = this.rng.next() < 0.4;
        const k = formatKey(
          miss
            ? this.keyspace + this.rng.nextInt(50, 200)
            : this.rng.nextInt(0, this.keyspace),
        );
        return { kind: 'get', key: k };
      }

      case 'mixed-ycsb':
      default: {
        if (r < 0.45) {
          const k = formatKey(this.rng.nextInt(0, this.keyspace));
          return { kind: 'put', key: k, value: this.randomValue(this.seqCounter) };
        }
        if (r < 0.8) {
          const miss = this.rng.next() < 0.25;
          const k = formatKey(
            miss
              ? this.keyspace + this.rng.nextInt(1, 100)
              : this.rng.nextInt(0, this.keyspace),
          );
          return { kind: 'get', key: k };
        }
        if (r < 0.9) {
          const k = formatKey(this.rng.nextInt(0, this.keyspace));
          return { kind: 'delete', key: k };
        }
        const start = this.rng.nextInt(0, this.keyspace - 15);
        return {
          kind: 'scan',
          startKey: formatKey(start),
          endKey: formatKey(start + this.rng.nextInt(5, 18)),
        };
      }
    }
  }
}
