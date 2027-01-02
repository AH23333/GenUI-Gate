import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { TextDecoder } from 'node:util';

const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Reads a regular UTF-8 file with a hard byte ceiling. The caller may stat the
 * path first for a friendly early rejection, but this read uses one descriptor
 * and still detects files that grow after that preflight.
 */
export function readBoundedUtf8File(path: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('file byte limit must be a non-negative safe integer');
  }

  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new RangeError('input is not a regular file');
    }
    if (stat.size > maxBytes) {
      throw new RangeError(`input is ${stat.size} bytes, exceeding the limit of ${maxBytes} bytes`);
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes <= maxBytes) {
      const remainingWithSentinel = maxBytes + 1 - totalBytes;
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remainingWithSentinel));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, totalBytes);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new RangeError(`input exceeds the limit of ${maxBytes} bytes`);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const bytes = Buffer.concat(chunks, totalBytes);
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new RangeError('input is not valid UTF-8');
    }
  } finally {
    closeSync(fd);
  }
}
