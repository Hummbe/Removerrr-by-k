/**
 * Zero-dependency, memory-safe Store-mode (method 0) ZIP builder.
 *
 * Precomputes each Blob's CRC-32 via streaming so the final ZIP Blob can be
 * assembled 100% synchronously inside a click handler without duplicating image
 * bytes in JS heap arrays or breaking iOS Safari user-gesture activation.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, chunk: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return c;
}

export async function computeBlobCrc32(blob: Blob): Promise<number> {
  let crc = 0xffffffff;

  if (typeof blob.stream === 'function') {
    const reader = blob.stream().getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          crc = updateCrc32(crc, value);
        }
      }
      return (crc ^ 0xffffffff) >>> 0;
    } finally {
      reader.releaseLock();
    }
  }

  const buffer = await blob.arrayBuffer();
  crc = updateCrc32(crc, new Uint8Array(buffer));
  return (crc ^ 0xffffffff) >>> 0;
}

export interface SyncZipEntry {
  filename: string;
  blob: Blob;
  crc32: number;
}

function deduplicateFilenames(entries: SyncZipEntry[]): string[] {
  const used = new Map<string, number>();
  return entries.map((entry) => {
    const raw = entry.filename || 'cleaned-image.png';
    const count = used.get(raw) ?? 0;
    used.set(raw, count + 1);
    if (count === 0) return raw;

    const dotIdx = raw.lastIndexOf('.');
    if (dotIdx > 0) {
      return `${raw.slice(0, dotIdx)}-${count + 1}${raw.slice(dotIdx)}`;
    }
    return `${raw}-${count + 1}`;
  });
}

export function buildZipBlobSync(entries: SyncZipEntry[]): Blob {
  const encoder = new TextEncoder();
  const names = deduplicateFilenames(entries);
  const blobParts: BlobPart[] = [];
  const centralHeaders: ArrayBuffer[] = [];
  const centralNames: ArrayBuffer[] = [];
  let offset = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const nameBytes = encoder.encode(names[i]);
    const nameBuf = nameBytes.buffer.slice(
      nameBytes.byteOffset,
      nameBytes.byteOffset + nameBytes.byteLength
    );
    const size = entry.blob.size;
    const crc = entry.crc32 >>> 0;

    const localHeader = new ArrayBuffer(30);
    const lv = new DataView(localHeader);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Store (no compression; PNG/JPG/WebP are already compressed)
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);

    blobParts.push(localHeader, nameBuf, entry.blob);

    const centralHeader = new ArrayBuffer(46);
    const cv = new DataView(centralHeader);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);

    centralHeaders.push(centralHeader);
    centralNames.push(nameBuf);

    offset += 30 + nameBytes.length + size;
  }

  let centralSize = 0;
  for (let i = 0; i < centralHeaders.length; i++) {
    blobParts.push(centralHeaders[i], centralNames[i]);
    centralSize += 46 + centralNames[i].byteLength;
  }

  const endRecord = new ArrayBuffer(22);
  const ev = new DataView(endRecord);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  blobParts.push(endRecord);

  return new Blob(blobParts, { type: 'application/zip' });
}
