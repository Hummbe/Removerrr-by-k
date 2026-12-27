/**
 * Removerrrr By K — TypeScript Watermark Removal Engine
 *
 * Wraps the exact mathematical Reverse Alpha Blending engine from
 * GargantuaX/gemini-watermark-remover (`src/lib/core/*`) with strict TypeScript types,
 * browser Canvas/ImageData adapters, and a Web Worker execution path for mobile responsiveness.
 *
 * Core formula:
 *   watermarked = α × logo + (1 − α) × original
 *   original    = (watermarked − α × logo) / (1 − α)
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
}

export interface ImageDataRemovalResult {
  imageData: ImageData;
  meta: WatermarkMeta;
}

export interface CanvasRemovalResult {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  meta: WatermarkMeta | null;
}

export interface BlobRemovalResult {
  blob: Blob;
  meta: WatermarkMeta | null;
  width: number;
  height: number;
  elapsedMs: number;
  usedWorker: boolean;
}

export interface WatermarkStatusPresentation {
  confirmed: boolean;
  tone: 'success' | 'warning' | 'neutral';
  label: string;
  detail: string;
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
  if (!map) {
    throw new Error(`Missing embedded alpha map for size: ${String(size)}`);
  }
  return map;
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
 * Process an HTMLImageElement, HTMLCanvasElement, or ImageBitmap directly.
 */
export async function removeWatermarkFromImage(
  image: HTMLImageElement | HTMLCanvasElement | ImageBitmap,
  options: RemoveOptions = {}
): Promise<CanvasRemovalResult> {
  const engine =
    options.engine instanceof WatermarkEngine
      ? options.engine
      : await getSharedWatermarkEngine();

  const canvas = await engine.removeWatermarkFromImage(image, options);
  return {
    canvas,
    meta: canvas.__watermarkMeta ?? null,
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
      detail: 'Original image preserved untouched.',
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

// --- Web Worker orchestration for non-blocking mobile processing ---

interface WorkerPendingJob {
  resolve: (value: {
    processedBuffer: ArrayBuffer;
    mimeType: string;
    meta: WatermarkMeta | null;
    width: number;
    height: number;
  }) => void;
  reject: (reason?: unknown) => void;
}

class WatermarkWorkerBridge {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, WorkerPendingJob>();

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(
      new URL('../workers/watermarkWorker.ts', import.meta.url),
      { type: 'module' }
    );
    worker.addEventListener('message', (event: MessageEvent) => {
      const payload = event.data;
      if (!payload || typeof payload.id !== 'number') return;
      const job = this.pending.get(payload.id);
      if (!job) return;
      this.pending.delete(payload.id);
      if (payload.ok) {
        job.resolve(payload.result);
      } else {
        job.reject(new Error(payload.error?.message || 'Worker processing failed'));
      }
    });
    worker.addEventListener('error', (event) => {
      const error = new Error(event.message || 'Watermark worker error');
      for (const job of this.pending.values()) {
        job.reject(error);
      }
      this.pending.clear();
      this.dispose();
    });
    this.worker = worker;
    return worker;
  }

  async processBuffer(
    inputBuffer: ArrayBuffer,
    mimeType: string,
    options: Omit<RemoveOptions, 'engine'> = {}
  ) {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<{
      processedBuffer: ArrayBuffer;
      mimeType: string;
      meta: WatermarkMeta | null;
      width: number;
      height: number;
    }>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage(
        {
          id,
          type: 'process-image',
          inputBuffer,
          mimeType,
          options,
        },
        [inputBuffer]
      );
    });
  }

  dispose() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.pending.clear();
  }
}

let workerBridge: WatermarkWorkerBridge | null = null;
let workerDisabled = false;

function canUseWorker(): boolean {
  return (
    !workerDisabled &&
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof createImageBitmap === 'function'
  );
}

async function decodeImageElement(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode image'));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Remove Gemini watermark from an image File/Blob completely client-side.
 * Uses a background Web Worker when supported, with automatic main-thread fallback.
 */
export async function removeWatermarkFromBlob(
  file: Blob,
  options: RemoveOptions = {}
): Promise<BlobRemovalResult> {
  const startedAt = performance.now();
  const mimeType = file.type || 'image/png';

  if (canUseWorker() && !options.engine && !options.getAlphaMap) {
    try {
      if (!workerBridge) {
        workerBridge = new WatermarkWorkerBridge();
      }
      const buffer = await file.arrayBuffer();
      const workerResult = await workerBridge.processBuffer(buffer, mimeType, {
        adaptiveMode: options.adaptiveMode,
        aggressiveLocatedFallback: options.aggressiveLocatedFallback,
        locatedAggressiveRemoval: options.locatedAggressiveRemoval,
        debugTimings: options.debugTimings,
      });

      return {
        blob: new Blob([workerResult.processedBuffer], {
          type: workerResult.mimeType || 'image/png',
        }),
        meta: workerResult.meta,
        width: workerResult.width,
        height: workerResult.height,
        elapsedMs: Math.round(performance.now() - startedAt),
        usedWorker: true,
      };
    } catch {
      // Disable worker path if blocked by environment/CSP and fall back cleanly
      workerDisabled = true;
      workerBridge?.dispose();
      workerBridge = null;
    }
  }

  let width = 0;
  let height = 0;
  let canvas: HTMLCanvasElement | OffscreenCanvas;
  let meta: WatermarkMeta | null = null;

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    try {
      width = bitmap.width;
      height = bitmap.height;
      const result = await removeWatermarkFromImage(bitmap, options);
      canvas = result.canvas;
      meta = result.meta;
    } finally {
      if (typeof bitmap.close === 'function') {
        bitmap.close();
      }
    }
  } else {
    const img = await decodeImageElement(file);
    width = img.naturalWidth || img.width;
    height = img.naturalHeight || img.height;
    const result = await removeWatermarkFromImage(img, options);
    canvas = result.canvas;
    meta = result.meta;
  }

  const blob = await canvasToBlob(canvas, 'image/png');
  canvas.width = 0;
  canvas.height = 0;
  return {
    blob,
    meta,
    width,
    height,
    elapsedMs: Math.round(performance.now() - startedAt),
    usedWorker: false,
  };
}
