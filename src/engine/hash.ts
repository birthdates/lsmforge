/**
 * Hashing utilities (CRC32, FNV-1a, Murmur3 finalizer) and deterministic PRNG.
 * SPDX-License-Identifier: GPL-3.0-only
 */

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/** Standard IEEE 802.3 CRC32 checksum for WAL record integrity. */
export function crc32(input: string): number {
  let crc = 0xffffffff;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    // Feed UTF-16 bytes deterministically (handles ASCII & BMP)
    crc = CRC32_TABLE[(crc ^ (code & 0xff)) & 0xff] ^ (crc >>> 8);
    if (code > 0xff) {
      crc = CRC32_TABLE[(crc ^ ((code >>> 8) & 0xff)) & 0xff] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 32-bit FNV-1a hash (used as h1 for Bloom filter double hashing). */
export function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Murmur3-inspired 32-bit mix hash (used as h2 for Bloom filter double hashing). */
export function murmurMix32(input: string, seed = 0x9747b28c): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    let k = input.charCodeAt(i);
    k = Math.imul(k, 0xcc9e2d51) >>> 0;
    k = ((k << 15) | (k >>> 17)) >>> 0;
    k = Math.imul(k, 0x1b873593) >>> 0;
    h ^= k;
    h = ((h << 13) | (h >>> 19)) >>> 0;
    h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  h ^= input.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Deterministic Mulberry32 PRNG for reproducible tests, skip lists, and workloads. */
export class SeededRNG {
  private state: number;

  constructor(seed = 42) {
    this.state = seed >>> 0;
  }

  /** Returns a float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Returns an integer in [min, max] inclusive. */
  nextInt(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** Zipfian-like skewed index picker in [0, n - 1] favoring lower indices. */
  nextSkewed(n: number, exponent = 1.6): number {
    const r = this.next();
    return Math.min(n - 1, Math.floor(Math.pow(r, exponent) * n));
  }
}

/** Format bytes into a concise human-readable string. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Zero-padded numeric key formatting so lexicographical sorting matches numeric order. */
export function formatKey(n: number, prefix = 'k'): string {
  return `${prefix}:${String(Math.max(0, Math.floor(n))).padStart(4, '0')}`;
}
