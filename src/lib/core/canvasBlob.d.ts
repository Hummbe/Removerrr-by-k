export function canvasToBlob(
  canvas: HTMLCanvasElement,
  type?: string,
  options?: {
    quality?: number;
    unavailableMessage?: string;
    nullBlobMessage?: string;
  }
): Promise<Blob>;
