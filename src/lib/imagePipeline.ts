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

export interface PipelineDebugInfo {
  inputName: string;
  inputMimeType: string;
  inputSizeBytes: number;
  naturalWidth: number | null;
  naturalHeight: number | null;
  maskLoaded: boolean | null;
  watermarkDetected: boolean | null;
  watermarkSource: string | null;
  watermarkSkipReason: string | null;
  modifiedPixels: number | null;
  outputSizeBytes: number | null;
  outputMimeType: string | null;
  errorMessage: string | null;
}

export interface PipelineOptions {
  adaptiveMode?: RemoveOptions['adaptiveMode'];
  outputFormat?: PipelineOutputFormat;
  quality?: number;
  signal?: AbortSignal;
  onStageChange?: (stage: PipelineStage, message: string) => void;
  onDebugUpdate?: (patch: Partial<PipelineDebugInfo>) => void;
}

export interface PipelineResult {
  blob: Blob;
  mimeType: SupportedImageMimeType;
  width: number;
  height: number;
  watermarkMeta: WatermarkMeta | null;
  inputMetadata: MetadataScanReport;
  outputMetadata: MetadataScanReport;
  debug: PipelineDebugInfo;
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

function yieldToUiPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(resolve, 0));
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Full two-stage client-side image processing pipeline:
 *   Stage 1 ("removing_watermark"): Runs Gemini Reverse Alpha Blending using standard DOM Canvas & HTMLImageElement.
 *   Stage 2 ("removing_metadata"): Re-encodes pixel buffer via fresh DOM Canvas + `canvas.toBlob()`,
 *     then scans the final Blob with `exifr` + container chunk inspection to confirm zero metadata.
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
    onDebugUpdate,
  } = options;

  const debugState: PipelineDebugInfo = {
    inputName: inputFile.name || 'image',
    inputMimeType: inputFile.type || '(empty)',
    inputSizeBytes: inputFile.size,
    naturalWidth: null,
    naturalHeight: null,
    maskLoaded: null,
    watermarkDetected: null,
    watermarkSource: null,
    watermarkSkipReason: null,
    modifiedPixels: null,
    outputSizeBytes: null,
    outputMimeType: null,
    errorMessage: null,
  };

  const emitDebug = (patch: Partial<PipelineDebugInfo>) => {
    Object.assign(debugState, patch);
    onDebugUpdate?.(patch);
  };

  const notify = (stage: PipelineStage, message: string) => {
    onStageChange?.(stage, message);
  };

  emitDebug(debugState);
  notify('idle', 'Ready to process');

  try {
    throwIfAborted(signal);

    // Inspect original input metadata before stripping
    const inputMetadata = await inspectImageMetadata(inputFile);
    throwIfAborted(signal);

    // --- Stage 1: Remove Watermark ---
    notify('removing_watermark', 'Removing Gemini watermark…');
    await yieldToUiPaint();
    throwIfAborted(signal);

    const stage1StartedAt = performance.now();
    let stage1Result: Awaited<ReturnType<typeof removeWatermarkFromBlob>>;
    try {
      stage1Result = await removeWatermarkFromBlob(inputFile, {
        adaptiveMode,
        onStage1Progress: (info) => {
          emitDebug({
            ...(info.maskLoaded !== undefined ? { maskLoaded: info.maskLoaded } : {}),
            ...(info.naturalWidth !== undefined ? { naturalWidth: info.naturalWidth } : {}),
            ...(info.naturalHeight !== undefined ? { naturalHeight: info.naturalHeight } : {}),
          });
        },
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      const msg = err instanceof Error ? err.message : String(err);
      emitDebug({ maskLoaded: debugState.maskLoaded ?? false });
      throw new Error(`Stage 1 (Remove watermark) failed: ${msg}`);
    }

    if (!stage1Result?.blob || stage1Result.blob.size === 0 || stage1Result.blob === inputFile) {
      throw new Error('Stage 1 (Remove watermark) failed: did not produce a valid processed Blob');
    }

    emitDebug({
      naturalWidth: stage1Result.width,
      naturalHeight: stage1Result.height,
      maskLoaded: stage1Result.maskLoaded,
      watermarkDetected: stage1Result.meta?.applied ?? false,
      watermarkSource: stage1Result.meta?.source ?? null,
      watermarkSkipReason: stage1Result.meta?.skipReason ?? null,
      modifiedPixels: stage1Result.modifiedPixels,
    });

    const watermarkMs = Math.round(performance.now() - stage1StartedAt);

    throwIfAborted(signal);

    // --- Stage 2: Remove Metadata & Verify Zero Metadata ---
    notify('removing_metadata', 'Stripping EXIF, GPS, ICC & AI tags…');
    await yieldToUiPaint();
    throwIfAborted(signal);

    const stage2StartedAt = performance.now();
    const targetMimeType =
      outputFormat === 'auto'
        ? normalizeSupportedMimeType(inputFile)
        : outputFormat;

    let stage2Result: Awaited<ReturnType<typeof stripImageMetadata>>;
    try {
      stage2Result = await stripImageMetadata(stage1Result.blob, {
        targetMimeType,
        quality,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Stage 2 (Remove metadata) failed: ${msg}`);
    }

    if (
      !stage2Result?.blob ||
      stage2Result.blob.size === 0 ||
      stage2Result.blob === inputFile ||
      stage2Result.blob === stage1Result.blob
    ) {
      throw new Error('Stage 2 (Remove metadata) failed: did not produce a newly encoded clean Blob');
    }

    emitDebug({
      outputSizeBytes: stage2Result.blob.size,
      outputMimeType: stage2Result.mimeType,
    });

    const metadataMs = Math.round(performance.now() - stage2StartedAt);
    const totalMs = Math.round(performance.now() - totalStartedAt);

    throwIfAborted(signal);
    notify('done', 'Watermark & metadata cleanly removed');

    return {
      blob: stage2Result.blob,
      mimeType: stage2Result.mimeType,
      width: stage2Result.width || stage1Result.width,
      height: stage2Result.height || stage1Result.height,
      watermarkMeta: stage1Result.meta,
      inputMetadata,
      outputMetadata: stage2Result.verification,
      debug: { ...debugState },
      timings: {
        watermarkMs,
        metadataMs,
        totalMs,
      },
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Image processing failed';
    emitDebug({ errorMessage: message });
    notify('error', message);
    throw error;
  }
}
