/**
 * Write-Ahead Log (WAL) with framed records, IEEE CRC32 checksums,
 * corruption detection, and crash recovery replay.
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { crc32 } from './hash.ts';
import type { Entry, RecordType, WALStats } from './types.ts';

export interface WALRecord {
  seq: number;
  type: RecordType;
  key: string;
  value: string | null;
  timestamp: number;
  checksum: number;
  byteLength: number;
}

export interface WALReplayResult {
  recovered: Entry[];
  scanned: number;
  corruptedSkipped: number;
}

function encodePayload(
  seq: number,
  type: RecordType,
  key: string,
  value: string | null,
  timestamp: number,
): string {
  return `${seq}|${type}|${timestamp}|${key.length}:${key}|${value === null ? -1 : value.length}:${value ?? ''}`;
}

export class WriteAheadLog {
  private records: WALRecord[] = [];
  private totalBytes = 0;
  private corruptedCount = 0;

  /** Append a durable record to the WAL before modifying the MemTable. */
  append(entry: Entry): WALRecord {
    const payload = encodePayload(entry.seq, entry.type, entry.key, entry.value, entry.timestamp);
    const checksum = crc32(payload);
    // 4-byte length prefix + payload + 4-byte CRC32
    const byteLength = payload.length + 8;
    const record: WALRecord = {
      seq: entry.seq,
      type: entry.type,
      key: entry.key,
      value: entry.value,
      timestamp: entry.timestamp,
      checksum,
      byteLength,
    };
    this.records.push(record);
    this.totalBytes += byteLength;
    return record;
  }

  /**
   * Simulate a torn/corrupted write on the most recent tail record.
   * Useful for testing and demonstrating CRC32 crash-recovery safety.
   */
  corruptTail(): boolean {
    if (this.records.length === 0) return false;
    const last = this.records[this.records.length - 1];
    last.checksum = (last.checksum ^ 0xdeadbeef) >>> 0;
    this.corruptedCount++;
    return true;
  }

  /**
   * Verify checksums and replay all valid WAL records with seq > minSeqExclusive.
   * Skips corrupted records (e.g., torn tail writes during sudden power loss).
   */
  replay(minSeqExclusive = -1): WALReplayResult {
    const recovered: Entry[] = [];
    let corruptedSkipped = 0;

    for (const rec of this.records) {
      const payload = encodePayload(rec.seq, rec.type, rec.key, rec.value, rec.timestamp);
      const expected = crc32(payload);
      if (rec.checksum !== expected) {
        corruptedSkipped++;
        continue;
      }
      if (rec.seq > minSeqExclusive) {
        recovered.push({
          key: rec.key,
          value: rec.value,
          seq: rec.seq,
          type: rec.type,
          timestamp: rec.timestamp,
        });
      }
    }

    return {
      recovered,
      scanned: this.records.length,
      corruptedSkipped,
    };
  }

  /** Drop records whose sequence numbers are already durably flushed to SSTables. */
  truncateUpTo(flushedMaxSeq: number): number {
    const kept: WALRecord[] = [];
    let keptBytes = 0;
    let dropped = 0;
    for (const rec of this.records) {
      if (rec.seq > flushedMaxSeq) {
        kept.push(rec);
        keptBytes += rec.byteLength;
      } else {
        dropped++;
      }
    }
    this.records = kept;
    this.totalBytes = keptBytes;
    this.corruptedCount = 0;
    return dropped;
  }

  getStats(): WALStats {
    const lastSeq = this.records.length > 0 ? this.records[this.records.length - 1].seq : 0;
    return {
      recordCount: this.records.length,
      byteSize: this.totalBytes,
      corruptedCount: this.corruptedCount,
      lastSeq,
    };
  }

  clear(): void {
    this.records = [];
    this.totalBytes = 0;
    this.corruptedCount = 0;
  }
}
