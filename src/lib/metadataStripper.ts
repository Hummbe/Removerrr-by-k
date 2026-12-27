import exifr from 'exifr';
import { canvasToBlob } from './core/canvasBlob.js';
import { loadHtmlImageFromBlob } from './watermarkRemover';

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
    while (marker === 0xff && offset + 2 < blob.size) {
      offset += 1;
      const next = await readSliceBytes(blob, offset + 1, offset + 2);
      marker = next[0];
    }

    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }

    if (offset + 4 > blob.size) break;
    const lenBytes = await readSliceBytes(blob, offset + 2, offset + 4);
    const segLen = (lenBytes[0] << 8) | lenBytes[1];
    if (segLen < 2) break;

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
  if (/\b(exif|make|model|lens|exposure|iso|fnumber|datetime|software|app1|exif)\b/i.test(joined)) {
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

async function runMetadataScan(
  blob: Blob,
  strictExifr: boolean
): Promise<MetadataScanReport> {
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
  } catch (error) {
    if (strictExifr) {
      throw new Error(
        `exifr verification scan failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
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

/**
 * Inspect an uploaded input image for pre-existing metadata tags before stripping.
 */
export async function inspectImageMetadata(blob: Blob): Promise<MetadataScanReport> {
  return runMetadataScan(blob, false);
}

function resolveCanvasMimeType(mime: SupportedImageMimeType): SupportedImageMimeType {
  if (mime === 'image/jpeg' || mime === 'image/webp' || mime === 'image/png') {
    return mime;
  }
  return 'image/png';
}

/**
 * Stage 2: Strip all metadata (EXIF, IPTC, XMP, GPS, ICC, AI tags) by drawing the
 * Stage 1 image via `HTMLImageElement` onto a fresh DOM `document.createElement('canvas')`,
 * exporting strictly via `canvas.toBlob()`, releasing canvas memory immediately, and
 * scanning the final Blob with `exifr` + container chunk inspection.
 */
export async function stripImageMetadata(
  inputBlob: Blob,
  options: MetadataStripOptions = {}
): Promise<MetadataStripResult> {
  if (typeof document === 'undefined') {
    throw new Error('DOM document is unavailable for metadata stripping canvas');
  }

  const requestedMime = resolveCanvasMimeType(
    options.targetMimeType ||
      (inputBlob.type.toLowerCase() === 'image/jpg'
        ? 'image/jpeg'
        : (inputBlob.type as SupportedImageMimeType)) ||
      'image/png'
  );
  const quality = options.quality ?? 0.96;

  const loaded = await loadHtmlImageFromBlob(inputBlob);
  const canvas = document.createElement('canvas');
  canvas.width = loaded.width;
  canvas.height = loaded.height;

  let encodedBlob: Blob;
  let actualMimeType: SupportedImageMimeType;

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not acquire 2D context on HTML5 canvas for metadata stripping');
    }

    if (requestedMime === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    ctx.drawImage(loaded.image, 0, 0, loaded.width, loaded.height);
    // Free source image memory before canvas encoding on mobile devices
    loaded.cleanup();

    encodedBlob = await canvasToBlob(canvas, requestedMime, {
      quality,
      nullBlobMessage: `Stage 2 canvas.toBlob() returned null for ${loaded.width}x${loaded.height} image`,
    });

    actualMimeType = resolveCanvasMimeType(
      (encodedBlob.type as SupportedImageMimeType) || requestedMime
    );
  } finally {
    loaded.cleanup();
    canvas.width = 0;
    canvas.height = 0;
  }

  const verification = await runMetadataScan(encodedBlob, true);
  if (!verification.isClean) {
    throw new Error(
      `Metadata verification failed: residual tags remained (${verification.summary})`
    );
  }

  return {
    blob: encodedBlob,
    mimeType: actualMimeType,
    width: loaded.width,
    height: loaded.height,
    verification,
  };
}
