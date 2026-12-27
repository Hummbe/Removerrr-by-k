import exifr from 'exifr';

export type SupportedImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface MetadataScanReport {
  isClean: boolean;
  foundTags: string[];
  foundCategories: string[];
  chunkFindings: string[];
  summary: string;
}

export interface MetadataStripOptions {
  targetMimeType?: SupportedImageMimeType;
  quality?: number;
}

export interface MetadataStripResult {
  blob: Blob;
  mimeType: SupportedImageMimeType;
  width: number;
  height: number;
  verification: MetadataScanReport;
}

const PNG_META_CHUNKS = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'iCCP', 'caBX']);
const WEBP_META_CHUNKS = new Set(['EXIF', 'XMP ', 'ICCP']);

async function readSliceBytes(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  const buf = await blob.slice(start, end).arrayBuffer();
  return new Uint8Array(buf);
}

function ascii4(bytes: Uint8Array, offset = 0): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

async function scanPngMetadataChunks(blob: Blob): Promise<string[]> {
  const findings: string[] = [];
  if (blob.size < 24) return findings;

  const sig = await readSliceBytes(blob, 0, 8);
  const isPng =
    sig[0] === 0x89 &&
    sig[1] === 0x50 &&
    sig[2] === 0x4e &&
    sig[3] === 0x47 &&
    sig[4] === 0x0d &&
    sig[5] === 0x0a &&
    sig[6] === 0x1a &&
    sig[7] === 0x0a;
  if (!isPng) return findings;

  let offset = 8;
  while (offset + 8 <= blob.size) {
    const header = await readSliceBytes(blob, offset, offset + 8);
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const length = view.getUint32(0, false);
    const type = ascii4(header, 4);

    if (PNG_META_CHUNKS.has(type)) {
      findings.push(`PNG:${type}`);
    }

    if (type === 'IEND') break;
    const next = offset + 12 + length;
    if (next <= offset || next > blob.size) break;
    offset = next;
  }

  return findings;
}

async function scanJpegMetadataMarkers(blob: Blob): Promise<string[]> {
  const findings: string[] = [];
  if (blob.size < 4) return findings;

  const head = await readSliceBytes(blob, 0, 2);
  if (head[0] !== 0xff || head[1] !== 0xd8) return findings;

  let offset = 2;
  while (offset + 4 <= blob.size) {
    const markerBytes = await readSliceBytes(blob, offset, offset + 2);
    if (markerBytes[0] !== 0xff) break;

    let marker = markerBytes[1];
    // Skip fill 0xFF padding bytes
    while (marker === 0xff && offset + 2 < blob.size) {
      offset += 1;
      const next = await readSliceBytes(blob, offset + 1, offset + 2);
      marker = next[0];
    }

    // SOS (0xDA) or EOI (0xD9): metadata markers appear before entropy scan
    if (marker === 0xda || marker === 0xd9) break;
    // Standalone markers without length
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }

    if (offset + 4 > blob.size) break;
    const lenBytes = await readSliceBytes(blob, offset + 2, offset + 4);
    const segLen = (lenBytes[0] << 8) | lenBytes[1];
    if (segLen < 2) break;

    // APP1..APP15 (0xE1..0xEF) and COM (0xFE) carry EXIF, XMP, IPTC, ICC, C2PA, comments
    // Note: APP0 (0xE0) is standard JFIF baseline density header
    if (marker >= 0xe1 && marker <= 0xef) {
      findings.push(`JPEG:APP${marker - 0xe0}`);
    } else if (marker === 0xfe) {
      findings.push('JPEG:COM');
    }

    offset += 2 + segLen;
  }

  return findings;
}

async function scanWebpMetadataChunks(blob: Blob): Promise<string[]> {
  const findings: string[] = [];
  if (blob.size < 16) return findings;

  const riff = await readSliceBytes(blob, 0, 12);
  if (ascii4(riff, 0) !== 'RIFF' || ascii4(riff, 8) !== 'WEBP') return findings;

  let offset = 12;
  while (offset + 8 <= blob.size) {
    const header = await readSliceBytes(blob, offset, offset + 8);
    const fourCC = ascii4(header, 0);
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const size = view.getUint32(4, true);

    if (WEBP_META_CHUNKS.has(fourCC)) {
      findings.push(`WEBP:${fourCC.trim()}`);
    }

    const paddedSize = size + (size % 2);
    const next = offset + 8 + paddedSize;
    if (next <= offset || next > blob.size) break;
    offset = next;
  }

  return findings;
}

async function scanContainerChunks(blob: Blob): Promise<string[]> {
  const type = blob.type.toLowerCase();
  if (type === 'image/png') return scanPngMetadataChunks(blob);
  if (type === 'image/jpeg' || type === 'image/jpg') return scanJpegMetadataMarkers(blob);
  if (type === 'image/webp') return scanWebpMetadataChunks(blob);

  // Fallback magic-byte detection if blob.type is empty
  const magic = await readSliceBytes(blob, 0, Math.min(12, blob.size));
  if (magic.length >= 4 && magic[0] === 0x89 && magic[1] === 0x50) {
    return scanPngMetadataChunks(blob);
  }
  if (magic.length >= 2 && magic[0] === 0xff && magic[1] === 0xd8) {
    return scanJpegMetadataMarkers(blob);
  }
  if (magic.length >= 12 && ascii4(magic, 0) === 'RIFF' && ascii4(magic, 8) === 'WEBP') {
    return scanWebpMetadataChunks(blob);
  }
  return [];
}

function classifyFoundCategories(tags: string[], chunkFindings: string[]): string[] {
  const categories = new Set<string>();
  const joined = `${tags.join(' ')} ${chunkFindings.join(' ')}`.toLowerCase();

  if (/\b(gps|latitude|longitude|altitude)\b/.test(joined)) categories.add('GPS');
  if (/\b(exif|make|model|lens|exposure|iso|fnumber|datetime|software|app1|eXIf)\b/i.test(joined)) {
    categories.add('EXIF');
  }
  if (/\b(xmp|creator|rights|description|app1)\b/.test(joined)) categories.add('XMP');
  if (/\b(iptc|byline|copyright|keywords|app13)\b/.test(joined)) categories.add('IPTC');
  if (/\b(icc|profile|iccp|app2)\b/.test(joined)) categories.add('ICC');
  if (/\b(text|itxt|ztxt|com|prompt|parameters|workflow|cabx|app11)\b/.test(joined)) {
    categories.add('AI/Text Tags');
  }

  return [...categories];
}

/**
 * Scan an image Blob with `exifr` and lightweight container chunk inspection
 * to detect any EXIF, IPTC, XMP, GPS, ICC, or AI generation text metadata.
 */
export async function inspectImageMetadata(blob: Blob): Promise<MetadataScanReport> {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = (await exifr.parse(blob, {
      tiff: true,
      exif: true,
      gps: true,
      iptc: true,
      xmp: true,
      icc: true,
      jfif: false,
      ihdr: false,
      multiSegment: true,
    })) as Record<string, unknown> | undefined;
  } catch {
    parsed = undefined;
  }

  const foundTags =
    parsed && typeof parsed === 'object'
      ? Object.keys(parsed).filter((key) => parsed![key] !== undefined && parsed![key] !== null)
      : [];

  const chunkFindings = await scanContainerChunks(blob);
  const foundCategories = classifyFoundCategories(foundTags, chunkFindings);
  const isClean = foundTags.length === 0 && chunkFindings.length === 0;

  let summary = 'Zero metadata verified';
  if (!isClean) {
    if (foundCategories.length > 0) {
      summary = `Detected ${foundCategories.join(', ')} (${foundTags.length} parsed tag${foundTags.length === 1 ? '' : 's'})`;
    } else {
      summary = `Detected ${foundTags.length + chunkFindings.length} metadata item(s)`;
    }
  }

  return {
    isClean,
    foundTags,
    foundCategories,
    chunkFindings,
    summary,
  };
}

function resolveCanvasMimeType(mime: SupportedImageMimeType): SupportedImageMimeType {
  if (mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/png') {
    return mime;
  }
  return 'image/png';
}

async function decodeImageForCleanCanvas(blob: Blob): Promise<{
  source: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    // Default imageOrientation ('from-image') bakes any EXIF orientation into the pixels
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => {
        if (typeof bitmap.close === 'function') {
          bitmap.close();
        }
      },
    };
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode image for metadata stripping'));
      img.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => {
        img.src = '';
      },
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function encodeCleanCanvasBlob(
  source: ImageBitmap | HTMLImageElement,
  width: number,
  height: number,
  mimeType: SupportedImageMimeType,
  quality: number
): Promise<{ blob: Blob; actualMimeType: SupportedImageMimeType }> {
  // Prefer an unattached HTML5 Canvas when DOM is available for widest Safari/Chrome
  // PNG/JPEG/WebP encoder compatibility; fall back to OffscreenCanvas in worker contexts.
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Could not acquire 2D canvas context for metadata stripping');
      }
      if (mimeType === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(source, 0, 0, width, height);

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((b) => resolve(b), mimeType, mimeType === 'image/png' ? undefined : quality);
      });

      if (!blob) {
        throw new Error(
          `Browser failed to encode ${width}×${height} image (canvas memory limit exceeded)`
        );
      }

      const actualMimeType = resolveCanvasMimeType(
        (blob.type as SupportedImageMimeType) || mimeType
      );
      return { blob, actualMimeType };
    } finally {
      // Immediately release backing GPU/CPU surface to protect mobile Safari/Chrome memory
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Could not acquire OffscreenCanvas 2D context');
      }
      if (mimeType === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(source, 0, 0, width, height);
      const blob = await canvas.convertToBlob({
        type: mimeType,
        quality: mimeType === 'image/png' ? undefined : quality,
      });
      const actualMimeType = resolveCanvasMimeType(
        (blob.type as SupportedImageMimeType) || mimeType
      );
      return { blob, actualMimeType };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  throw new Error('No HTML5 Canvas runtime available for metadata stripping');
}

/**
 * Stage 2: Strip all metadata (EXIF, IPTC, XMP, GPS, ICC, AI tags) by re-encoding
 * the raw pixel buffer through a clean offscreen HTML5 Canvas, then scan the final
 * Blob with `exifr` + container chunk inspection to confirm zero metadata remains.
 */
export async function stripImageMetadata(
  inputBlob: Blob,
  options: MetadataStripOptions = {}
): Promise<MetadataStripResult> {
  const requestedMime = resolveCanvasMimeType(
    options.targetMimeType ||
      (inputBlob.type.toLowerCase() === 'image/jpg'
        ? 'image/jpeg'
        : (inputBlob.type as SupportedImageMimeType)) ||
      'image/png'
  );
  const quality = options.quality ?? 0.96;

  const decoded = await decodeImageForCleanCanvas(inputBlob);
  let encoded: { blob: Blob; actualMimeType: SupportedImageMimeType };

  try {
    // Encode onto fresh canvas, then release source bitmap right away in finally
    encoded = await encodeCleanCanvasBlob(
      decoded.source,
      decoded.width,
      decoded.height,
      requestedMime,
      quality
    );
  } finally {
    decoded.cleanup();
  }

  const verification = await inspectImageMetadata(encoded.blob);
  if (!verification.isClean) {
    throw new Error(
      `Metadata verification failed: residual tags remained (${verification.summary})`
    );
  }

  return {
    blob: encoded.blob,
    mimeType: encoded.actualMimeType,
    width: decoded.width,
    height: decoded.height,
    verification,
  };
}
