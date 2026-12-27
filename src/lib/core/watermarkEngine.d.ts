import type {
  RemoveOptions,
  WatermarkConfig,
  WatermarkMeta,
  WatermarkPosition,
} from '../watermarkRemover';

export function detectWatermarkConfig(
  imageWidth: number,
  imageHeight: number
): WatermarkConfig;

export function calculateWatermarkPosition(
  imageWidth: number,
  imageHeight: number,
  config: WatermarkConfig
): WatermarkPosition;

export function removeRepeatedWatermarkLayers(
  imageData: ImageData,
  alphaMap: Float32Array,
  position: WatermarkPosition,
  options?: Record<string, unknown>
): {
  imageData: ImageData;
  passCount: number;
  attemptedPassCount: number;
  stopReason: string;
  passes: unknown[];
};

export type WatermarkEngineCanvas = HTMLCanvasElement & {
  __watermarkMeta?: WatermarkMeta;
  __watermarkModifiedPixels?: number;
  __watermarkMaskLoaded?: boolean;
  __watermarkTiming?: Record<string, unknown>;
};

export class WatermarkEngine {
  alphaMaps: Record<string, Float32Array>;
  static create(): Promise<WatermarkEngine>;
  getAlphaMap(size: number | string): Promise<Float32Array>;
  removeWatermarkFromImage(
    image: HTMLImageElement | HTMLCanvasElement,
    options?: Omit<RemoveOptions, 'engine'>
  ): Promise<WatermarkEngineCanvas>;
  getWatermarkInfo(
    imageWidth: number,
    imageHeight: number
  ): {
    size: number;
    position: WatermarkPosition;
    config: WatermarkConfig;
  };
}
