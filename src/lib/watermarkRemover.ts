/**
 * Removerrrr By K — TypeScript Watermark Removal Engine
 *
 * Wraps the exact mathematical Reverse Alpha Blending engine from
 * GargantuaX/gemini-watermark-remover (`src/lib/core/*`) using standard
 * DOM HTML5 Canvas (`document.createElement('canvas')`, `canvas.toBlob()`)
 * and `HTMLImageElement` (`new Image()` + `URL.createObjectURL`) for maximum
 * mobile Safari and Android Chrome reliability.
 */

import { interpolateAlphaMap } from './core/adaptiveDetector.js';
import { canvasToBlob } from './core/canvasBlob.js';
import { getEmbeddedAlphaMap } from './core/embeddedAlphaMaps.js';
import {
  isConfirmedWatermarkDecision,
  resolveProcessedStatusPresentation,
} from './core/watermarkDisplay.js';
import {
  WatermarkEngine,
  calculateWatermarkPosition,
  detectWatermarkConfig,
  removeRepeatedWatermarkLayers,
} from './core/watermarkEngine.js';
import { processWatermarkImageData } from './core/watermarkProcessor.js';

export interface WatermarkPosition {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WatermarkConfig {
  logoSize: number;
  marginRight: number;
  marginBottom: number;
  alphaVariant?: string;
}

export interface WatermarkHaloMeta {
  bandCount: number;
  outerCount: number;
  bandMeanLum: number;
  outerMeanLum: number;
  bandStdLum: number;
  outerStdLum: number;
  deltaLum: number;
  positiveDeltaLum: number;
  visibility: number;
}

export interface WatermarkResidualVisibilityMeta {
  visible: boolean;
  positiveHaloLum: number;
  haloVisibility: number;
  spatialResidual: number;
  gradientResidual: number;
  visiblePositiveHalo: boolean;
  visibleGradientResidual: boolean;
  visibleSpatialResidual: boolean;
  halo?: WatermarkHaloMeta;
}

export interface WatermarkDetectionMeta {
  adaptiveConfidence: number | null;
  originalSpatialScore: number | null;
  originalGradientScore: number | null;
  processedSpatialScore: number | null;
  processedGradientScore: number | null;
  suppressionGain: number | null;
  residualVisibility?: WatermarkResidualVisibilityMeta | null;
}

export interface WatermarkSelectionDebug {
  candidateSource: string | null;
  initialConfig: WatermarkConfig | null;
  initialPosition: WatermarkPosition | null;
  finalConfig: WatermarkConfig | null;
  finalPosition: WatermarkPosition | null;
  texturePenalty: number | null;
  tooDark: boolean;
  tooFlat: boolean;
  hardReject: boolean;
  usedCatalogVariant: boolean;
  usedSizeJitter: boolean;
  usedLocalShift: boolean;
  usedAdaptive: boolean;
  usedPreviewAnchor: boolean;
}

export interface WatermarkMeta {
  applied: boolean;
  skipReason: string | null;
  size: number | null;
  position: WatermarkPosition | null;
  config: WatermarkConfig | null;
  detection: WatermarkDetectionMeta;
  source: string;
  decisionTier: string | null;
  alphaGain: number;
  passCount: number;
  attemptedPassCount: number;
  passStopReason: string | null;
  qualityStatus?: 'visible-residual' | 'possible-content-damage' | 'mixed' | string | null;
  selectionDebug?: WatermarkSelectionDebug | null;
  presenceConfirmed?: boolean;
  bestEffort?: boolean;
  bestEffortReason?: string | null;
  retryRecommended?: boolean | null;
  decisionPath?: Record<string, unknown> | null;
  finalAlphaResample?: string | null;
}

export interface RemoveOptions {
  adaptiveMode?: 'auto' | 'always' | 'never' | 'off';
  aggressiveLocatedFallback?: boolean;
  locatedAggressiveRemoval?: boolean;
  debugTimings?: boolean;
  engine?: WatermarkEngine;
  alpha48?: Float32Array;
  alpha96?: Float32Array;
  alpha36V2?: Float32Array;
  alpha96Variants?: Record<string, Float32Array>;
  getAlphaMap?: (size: number | string) => Float32Array;
  onStage1Progress?: (info: {
    maskLoaded?: boolean;
    naturalWidth?: number;
    naturalHeight?: number;
  }) => void;
}

export interface ImageDataRemovalResult {
  imageData: ImageData;
  meta: WatermarkMeta;
}

export interface CanvasRemovalResult {
  canvas: HTMLCanvasElement;
  meta: WatermarkMeta | null;
  modifiedPixels: number;
  maskLoaded: boolean;
}

export interface BlobRemovalResult {
  blob: Blob;
  meta: WatermarkMeta | null;
  width: number;
  height: number;
  elapsedMs: number;
  modifiedPixels: number;
  maskLoaded: boolean;
}

export interface WatermarkStatusPresentation {
  confirmed: boolean;
  tone: 'success' | 'warning' | 'neutral';
  label: string;
  detail: string;
}

export interface LoadedHtmlImage {
  image: HTMLImageElement;
  width: number;
  height: number;
  cleanup: () => void;
}

export {
  WatermarkEngine,
  calculateWatermarkPosition,
  detectWatermarkConfig,
  removeRepeatedWatermarkLayers,
  getEmbeddedAlphaMap,
  interpolateAlphaMap,
};

let sharedEnginePromise: Promise<WatermarkEngine> | null = null;

export function getSharedWatermarkEngine(): Promise<WatermarkEngine> {
  if (!sharedEnginePromise) {
    sharedEnginePromise = WatermarkEngine.create().catch((err) => {
      sharedEnginePromise = null;
      throw err;
    });
  }
  return sharedEnginePromise;
}

function buildEmbeddedGetAlphaMap(
  alpha48: Float32Array,
  alpha96: Float32Array,
  alpha36V2: Float32Array
): (size: number | string) => Float32Array {
  return (size: number | string) => {
    if (size === 48) return alpha48;
    if (size === 96) return alpha96;
    if (size === '36-v2') return alpha36V2;
    return interpolateAlphaMap(alpha96, 96, Number(size));
  };
}

function requireEmbeddedMap(size: number | string): Float32Array {
  const map = getEmbeddedAlphaMap(size);
  if (!map || map.length === 0) {
    throw new Error(`Failed to decode embedded watermark mask for size: ${String(size)}`);
  }
  return map;
}

/**
 * Verify all embedded watermark alpha masks decode cleanly with zero network/CORS fetches.
 */
export function assertEmbeddedAlphaMapsReady(): void {
  const requiredKeys: Array<number | string> = [
    48,
    96,
    '36-v2',
    '96-20260520',
    '96-outline-light',
    '96-outline-dark',
  ];
  for (const key of requiredKeys) {
    requireEmbeddedMap(key);
  }
}

/**
 * Standard mobile-compatible image loader using `HTMLImageElement` + `URL.createObjectURL`.
 * Explicitly waits for `img.onload` before reading `img.naturalWidth` and `img.naturalHeight`.
 */
export async function loadHtmlImageFromBlob(blob: Blob): Promise<LoadedHtmlImage> {
  if (!blob || blob.size === 0) {
    throw new Error('Cannot load empty image blob');
  }

  const objectUrl = URL.createObjectURL(blob);
  const img = new Image();

  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () =>
        reject(new Error('Browser failed to decode image via HTMLImageElement'));
      img.src = objectUrl;
    });

    const width = img.naturalWidth;
    const height = img.naturalHeight;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new Error(`Loaded image has invalid dimensions (${width}x${height})`);
    }

    return {
      image: img,
      width,
      height,
      cleanup: () => {
        URL.revokeObjectURL(objectUrl);
        img.onload = null;
        img.onerror = null;
        img.src = '';
      },
    };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    img.onload = null;
    img.onerror = null;
    img.src = '';
    throw error;
  }
}

/**
 * Synchronous ImageData watermark removal preserving 100% of the core pipeline.
 */
export function removeWatermarkFromImageDataSync(
  imageData: ImageData,
  options: Omit<RemoveOptions, 'engine'> = {}
): ImageDataRemovalResult {
  const alpha48 = options.alpha48 || requireEmbeddedMap(48);
  const alpha96 = options.alpha96 || requireEmbeddedMap(96);
  const alpha36V2 = options.alpha36V2 || requireEmbeddedMap('36-v2');
  const alpha96Variants = options.alpha96Variants || {
    '20260520': requireEmbeddedMap('96-20260520'),
    'outline-light': requireEmbeddedMap('96-outline-light'),
    'outline-dark': requireEmbeddedMap('96-outline-dark'),
  };

  return processWatermarkImageData(imageData, {
    ...options,
    alpha48,
    alpha96,
    alpha96Variants,
    getAlphaMap:
      options.getAlphaMap || buildEmbeddedGetAlphaMap(alpha48, alpha96, alpha36V2),
  });
}

/**
 * Asynchronous ImageData watermark removal using the WatermarkEngine cache.
 */
export async function removeWatermarkFromImageData(
  imageData: ImageData,
  options: RemoveOptions = {}
): Promise<ImageDataRemovalResult> {
  const engine =
    options.engine instanceof WatermarkEngine
      ? options.engine
      : await getSharedWatermarkEngine();

  const [alpha48, alpha96, alpha36V2, alpha96Margin, alpha96OutlineLight, alpha96OutlineDark] =
    await Promise.all([
      engine.getAlphaMap(48),
      engine.getAlphaMap(96),
      options.alpha36V2 ? Promise.resolve(options.alpha36V2) : engine.getAlphaMap('36-v2'),
      engine.getAlphaMap('96-20260520'),
      engine.getAlphaMap('96-outline-light'),
      engine.getAlphaMap('96-outline-dark'),
    ]);

  const alpha96Variants = options.alpha96Variants || {
    '20260520': alpha96Margin,
    'outline-light': alpha96OutlineLight,
    'outline-dark': alpha96OutlineDark,
  };

  return processWatermarkImageData(imageData, {
    ...options,
    alpha48,
    alpha96,
    alpha96Variants,
    getAlphaMap:
      options.getAlphaMap || buildEmbeddedGetAlphaMap(alpha48, alpha96, alpha36V2),
  });
}

/**
 * Process an HTMLImageElement or HTMLCanvasElement directly on a standard DOM canvas.
 */
export async function removeWatermarkFromImage(
  image: HTMLImageElement | HTMLCanvasElement,
  options: RemoveOptions = {}
): Promise<CanvasRemovalResult> {
  assertEmbeddedAlphaMapsReady();

  const engine =
    options.engine instanceof WatermarkEngine
      ? options.engine
      : await getSharedWatermarkEngine();

  const canvas = await engine.removeWatermarkFromImage(image, options);
  return {
    canvas,
    meta: canvas.__watermarkMeta ?? null,
    modifiedPixels: canvas.__watermarkModifiedPixels ?? 0,
    maskLoaded: canvas.__watermarkMaskLoaded ?? true,
  };
}

/**
 * Estimate expected watermark geometry from image dimensions alone.
 */
export function estimateWatermarkRegion(width: number, height: number): {
  size: number;
  position: WatermarkPosition;
  config: WatermarkConfig;
} {
  const config = detectWatermarkConfig(width, height);
  const position = calculateWatermarkPosition(width, height, config);
  return {
    size: config.logoSize,
    position,
    config,
  };
}

export function getWatermarkStatusPresentation(
  meta: WatermarkMeta | null
): WatermarkStatusPresentation {
  if (!meta) {
    return {
      confirmed: false,
      tone: 'neutral',
      label: 'Processed',
      detail: 'Image processed locally.',
    };
  }

  const confirmed = isConfirmedWatermarkDecision({ processedMeta: meta });
  const presentation = resolveProcessedStatusPresentation({ processedMeta: meta });

  if (!confirmed || presentation.messageKey === 'skipped') {
    return {
      confirmed: false,
      tone: 'neutral',
      label: 'No Watermark Found',
      detail: 'Original pixels preserved.',
    };
  }

  if (presentation.messageKey === 'visibleResidual') {
    return {
      confirmed: true,
      tone: 'warning',
      label: 'Cleaned (Check Corner)',
      detail: 'Watermark removed; faint compression residue may remain.',
    };
  }

  if (presentation.messageKey === 'possibleContentDamage') {
    return {
      confirmed: true,
      tone: 'warning',
      label: 'Best-Effort Clean',
      detail: 'Watermark removed; inspect corner detail.',
    };
  }

  if (presentation.messageKey === 'mixedQualityWarning') {
    return {
      confirmed: true,
      tone: 'warning',
      label: 'Cleaned with Caution',
      detail: 'Watermark removed; minor residual or distortion possible.',
    };
  }

  return {
    confirmed: true,
    tone: 'success',
    label: 'Watermark Removed',
    detail: meta.position
      ? `Cleared ${meta.position.width}×${meta.position.height}px region via Reverse Alpha Blending.`
      : 'Cleared via Reverse Alpha Blending.',
  };
}

/**
 * Remove Gemini watermark from an image File/Blob completely client-side using
 * standard `HTMLImageElement` + DOM `document.createElement('canvas')` + `canvas.toBlob()`.
 * Releases all canvas memory immediately after encoding and never swallows errors.
 */
export async function removeWatermarkFromBlob(
  file: Blob,
  options: RemoveOptions = {}
): Promise<BlobRemovalResult> {
  const startedAt = performance.now();
  assertEmbeddedAlphaMapsReady();
  options.onStage1Progress?.({ maskLoaded: true });

  const loaded = await loadHtmlImageFromBlob(file);
  options.onStage1Progress?.({
    naturalWidth: loaded.width,
    naturalHeight: loaded.height,
  });
  let canvas: HTMLCanvasElement | null = null;

  try {
    const result = await removeWatermarkFromImage(loaded.image, options);
    canvas = result.canvas;

    const blob = await canvasToBlob(canvas, 'image/png', {
      nullBlobMessage: 'Stage 1 canvas.toBlob() returned null (mobile memory limit may be exceeded)',
    });

    return {
      blob,
      meta: result.meta,
      width: loaded.width,
      height: loaded.height,
      elapsedMs: Math.round(performance.now() - startedAt),
      modifiedPixels: result.modifiedPixels,
      maskLoaded: result.maskLoaded,
    };
  } finally {
    loaded.cleanup();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
