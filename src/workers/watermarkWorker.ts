import { canvasToBlob } from '../lib/core/canvasBlob.js';
import { WatermarkEngine } from '../lib/core/watermarkEngine.js';

let enginePromise: Promise<WatermarkEngine> | null = null;

function getEngine(): Promise<WatermarkEngine> {
  if (!enginePromise) {
    enginePromise = WatermarkEngine.create();
  }
  return enginePromise;
}

self.addEventListener('message', async (event: MessageEvent) => {
  const payload = event.data;
  if (!payload || typeof payload.type !== 'string') return;

  if (payload.type === 'ping') {
    self.postMessage({ id: payload.id, ok: true, result: { ready: true } });
    return;
  }

  if (payload.type !== 'process-image') return;

  const { id, inputBuffer, mimeType, options } = payload as {
    id: number;
    inputBuffer: ArrayBuffer;
    mimeType?: string;
    options?: Record<string, unknown>;
  };

  try {
    const engine = await getEngine();
    const inputBlob = new Blob([inputBuffer], { type: mimeType || 'image/png' });
    const imageBitmap = await createImageBitmap(inputBlob);
    const width = imageBitmap.width;
    const height = imageBitmap.height;

    let canvas: Awaited<ReturnType<WatermarkEngine['removeWatermarkFromImage']>>;
    let meta: unknown = null;
    let pngBlob: Blob;
    try {
      canvas = await engine.removeWatermarkFromImage(imageBitmap, options || {});
      meta = canvas.__watermarkMeta || null;
      if (typeof imageBitmap.close === 'function') {
        imageBitmap.close();
      }
      pngBlob = await canvasToBlob(canvas, 'image/png', {
        nullBlobMessage: 'Failed to encode PNG blob',
      });
    } finally {
      if (typeof imageBitmap.close === 'function') {
        try {
          imageBitmap.close();
        } catch {
          // already closed
        }
      }
      if (canvas!) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }

    const processedBuffer = await pngBlob.arrayBuffer();

    self.postMessage(
      {
        id,
        ok: true,
        result: {
          processedBuffer,
          mimeType: 'image/png',
          meta,
          width,
          height,
        },
      },
      { transfer: [processedBuffer] }
    );
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: {
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
});
