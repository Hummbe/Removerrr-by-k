export function canvasToBlob(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  type?: string,
  options?: {
    unavailableMessage?: string;
    nullBlobMessage?: string;
  }
): Promise<Blob>;
