import {
  inspectImageMetadata,
  stripImageMetadata,
  type MetadataScanReport,
  type SupportedImageMimeType,
} from './metadataStripper';
import {
  removeWatermarkFromBlob,
  type RemoveOptions,
  type WatermarkMeta,
} from './watermarkRemover';

export type PipelineStage =
  | 'idle'
  | 'removing_watermark'
  | 'removing_metadata'
  | 'done'
  | 'error';

export type PipelineOutputFormat = 'auto' | SupportedImageMimeType;

export interface PipelineOptions {
  adaptiveMode?: RemoveOptions['adaptiveMode'];
  outputFormat?: PipelineOutputFormat;
  quality?: number;
  signal?: AbortSignal;
  onStageChange?: (stage: PipelineStage, message: string) => void;
}

export interface PipelineResult {
  blob: Blob;
  mimeType: SupportedImageMimeType;
  width: number;
  height: number;
  watermarkMeta: WatermarkMeta | null;
  inputMetadata: MetadataScanReport;
  outputMetadata: MetadataScanReport;
  usedWorker: boolean;
  timings: {
    watermarkMs: number;
    metadataMs: number;
    totalMs: number;
  };
}

export function normalizeSupportedMimeType(
  file: Pick<Blob, 'type'> & { name?: string }
): SupportedImageMimeType {
  const lowerType = (file.type || '').toLowerCase();
  if (lowerType === 'image/jpeg' || lowerType === 'image/jpg') return 'image/jpeg';
  if (lowerType === 'image/webp') return 'image/webp';
  if (lowerType === 'image/png') return 'image/png';

  const name = (file.name || '').toLowerCase();
  if (/\.jpe?g$/.test(name)) return 'image/jpeg';
  if (/\.webp$/.test(name)) return 'image/webp';
  return 'image/png';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Processing cancelled');
    err.name = 'AbortError';
    throw err;
  }
}

/**
 * Full two-stage client-side image processing pipeline:
 *   Stage 1 ("removing_watermark"): Runs Gemini Reverse Alpha Blending via `gemini-watermark-remover`.
 *   Stage 2 ("removing_metadata"): Re-encodes pixel buffer via clean offscreen HTML5 Canvas
 *     to strip EXIF, IPTC, XMP, GPS, ICC, and AI tags, then verifies zero metadata via `exifr`.
 *
 * Emits live stage updates: "idle" -> "removing_watermark" -> "removing_metadata" -> "done" | "error".
 */
export async function processImagePipeline(
  inputFile: Blob & { name?: string },
  options: PipelineOptions = {}
): Promise<PipelineResult> {
  const totalStartedAt = performance.now();
  const {
    adaptiveMode = 'auto',
    outputFormat = 'auto',
    quality = 0.96,
    signal,
    onStageChange,
  } = options;

  const notify = (stage: PipelineStage, message: string) => {
    onStageChange?.(stage, message);
  };

  notify('idle', 'Ready to process');

  try {
    throwIfAborted(signal);

    // Inspect original input metadata in parallel/header-only before stripping
    const inputMetadataPromise = inspectImageMetadata(inputFile);

    // --- Stage 1: Remove Watermark ---
    notify('removing_watermark', 'Removing Gemini watermark…');
    const stage1StartedAt = performance.now();
    const stage1Result = await removeWatermarkFromBlob(inputFile, {
      adaptiveMode,
    });
    const watermarkMs = Math.round(performance.now() - stage1StartedAt);

    throwIfAborted(signal);

    // --- Stage 2: Remove Metadata & Verify Zero Metadata ---
    notify('removing_metadata', 'Stripping EXIF, GPS, ICC & AI tags…');
    const stage2StartedAt = performance.now();
    const targetMimeType =
      outputFormat === 'auto'
        ? normalizeSupportedMimeType(inputFile)
        : outputFormat;

    // Pass Stage 1's output into Stage 2; once stripImageMetadata finishes,
    // Stage 1's intermediate blob goes out of scope so memory is reclaimed cleanly.
    const stage2Result = await stripImageMetadata(stage1Result.blob, {
      targetMimeType,
      quality,
    });
    const metadataMs = Math.round(performance.now() - stage2StartedAt);

    throwIfAborted(signal);

    const inputMetadata = await inputMetadataPromise;
    const totalMs = Math.round(performance.now() - totalStartedAt);

    notify('done', 'Watermark & metadata cleanly removed');

    return {
      blob: stage2Result.blob,
      mimeType: stage2Result.mimeType,
      width: stage2Result.width || stage1Result.width,
      height: stage2Result.height || stage1Result.height,
      watermarkMeta: stage1Result.meta,
      inputMetadata,
      outputMetadata: stage2Result.verification,
      usedWorker: stage1Result.usedWorker,
      timings: {
        watermarkMs,
        metadataMs,
        totalMs,
      },
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Image processing failed';
    notify('error', message);
    throw error;
  }
}
