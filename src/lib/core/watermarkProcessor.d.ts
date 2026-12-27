import type { WatermarkMeta } from '../watermarkRemover';

export function processWatermarkImageData(
  imageData: ImageData,
  options?: Record<string, unknown>
): {
  imageData: ImageData;
  meta: WatermarkMeta;
  debugTimings?: Record<string, unknown> | null;
};
