/**
 * Compact Bloom Filter using Kirsch-Mitzenmacher double hashing.
 * Guarantees zero false negatives and tracks theoretical false-positive rate.
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { fnv1a32, murmurMix32 } from './hash.ts';
import type { BloomStats } from './types.ts';

export class BloomFilter {
  public readonly bitCount: number;
  public readonly hashCount: number;
  public readonly bitsPerKey: number;
  private readonly bytes: Uint8Array;
  private itemCount = 0;

  constructor(expectedItems: number, bitsPerKey = 10) {
    const n = Math.max(1, expectedItems);
    const bpk = Math.max(2, Math.min(32, bitsPerKey));
    this.bitsPerKey = bpk;
    // Minimum 64 bits so tiny SSTables still get meaningful spread
    this.bitCount = Math.max(64, Math.ceil(n * bpk));
    // Optimal hash count k = (m/n) * ln(2), clamped to [1, 16]
    this.hashCount = Math.max(1, Math.min(16, Math.round(bpk * Math.LN2)));
    this.bytes = new Uint8Array(Math.ceil(this.bitCount / 8));
  }

  /** Add a key to the filter. */
  add(key: string): void {
    const h1 = fnv1a32(key);
    const h2 = murmurMix32(key) | 1; // Ensure odd step for full cycle coverage
    for (let i = 0; i < this.hashCount; i++) {
      const bit = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      this.bytes[bit >>> 3] |= 1 << (bit & 7);
    }
    this.itemCount++;
  }

  /**
   * Returns false if the key is DEFINITELY NOT in the set.
   * Returns true if the key is PROBABLY in the set.
   */
  mightContain(key: string): boolean {
    const h1 = fnv1a32(key);
    const h2 = murmurMix32(key) | 1;
    for (let i = 0; i < this.hashCount; i++) {
      const bit = ((h1 + Math.imul(i, h2)) >>> 0) % this.bitCount;
      if ((this.bytes[bit >>> 3] & (1 << (bit & 7))) === 0) {
        return false;
      }
    }
    return true;
  }

  /** Theoretical false-positive probability: (1 - e^(-k*n/m))^k */
  getEstimatedFpr(): number {
    if (this.itemCount === 0) return 0;
    const exponent = (-this.hashCount * this.itemCount) / this.bitCount;
    return Math.pow(1 - Math.exp(exponent), this.hashCount);
  }

  /** Number of keys inserted. */
  getItemCount(): number {
    return this.itemCount;
  }

  /** Byte footprint of the bit array. */
  getByteSize(): number {
    return this.bytes.byteLength;
  }

  /** Export a bounded bit sample for compact UI rendering. */
  getBitSample(maxBits = 96): number[] {
    const count = Math.min(maxBits, this.bitCount);
    const stride = this.bitCount / count;
    const sample: number[] = [];
    for (let i = 0; i < count; i++) {
      const bitIdx = Math.floor(i * stride);
      sample.push((this.bytes[bitIdx >>> 3] & (1 << (bitIdx & 7))) !== 0 ? 1 : 0);
    }
    return sample;
  }

  /** Serialize to a plain JSON-safe object. */
  toJSON(): {
    bitCount: number;
    hashCount: number;
    bitsPerKey: number;
    itemCount: number;
    bytes: number[];
  } {
    return {
      bitCount: this.bitCount,
      hashCount: this.hashCount,
      bitsPerKey: this.bitsPerKey,
      itemCount: this.itemCount,
      bytes: Array.from(this.bytes),
    };
  }

  /** Reconstruct a BloomFilter from serialized JSON data. */
  static fromJSON(data: {
    bitCount: number;
    hashCount: number;
    bitsPerKey: number;
    itemCount: number;
    bytes: number[];
  }): BloomFilter {
    const bf = new BloomFilter(1, data.bitsPerKey);
    Object.assign(bf, {
      bitCount: data.bitCount,
      hashCount: data.hashCount,
      bitsPerKey: data.bitsPerKey,
      itemCount: data.itemCount,
      bytes: new Uint8Array(data.bytes),
    });
    return bf;
  }

  /** Build summary stats for inspectors and metrics. */
  getStats(): BloomStats {
    return {
      bitCount: this.bitCount,
      hashCount: this.hashCount,
      itemCount: this.itemCount,
      bitsPerKey: this.bitsPerKey,
      estimatedFpr: this.getEstimatedFpr(),
      bitSample: this.getBitSample(96),
    };
  }
}
