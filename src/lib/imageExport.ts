import {
  stripImageMetadata,
  type SupportedImageMimeType,
} from './metadataStripper';
import type { PipelineOutputFormat } from './imagePipeline';

export type ExportFormat = PipelineOutputFormat;

const FORMAT_EXTENSION: Record<SupportedImageMimeType, string> = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
};

const DOWNLOAD_REVOKE_DELAY_MS = 30_000;
const pendingDownloadUrls = new Set<string>();
let unloadListenerAttached = false;

function revokeDownloadUrl(url: string): void {
  if (!pendingDownloadUrls.has(url)) return;
  pendingDownloadUrls.delete(url);
  URL.revokeObjectURL(url);
}

function attachPageHideCleanup(): void {
  if (unloadListenerAttached || typeof window === 'undefined') return;
  unloadListenerAttached = true;
  window.addEventListener('pagehide', () => {
    for (const url of pendingDownloadUrls) {
      URL.revokeObjectURL(url);
    }
    pendingDownloadUrls.clear();
  });
}

export function buildCleanFilename(
  originalName: string,
  mimeType: SupportedImageMimeType
): string {
  const base = originalName.replace(/\.[^.]+$/, '') || 'image';
  return `cleaned-${base}.${FORMAT_EXTENSION[mimeType]}`;
}

export async function prepareExportBlob(
  cleanBlob: Blob,
  currentMime: SupportedImageMimeType,
  requestedFormat: ExportFormat
): Promise<{ blob: Blob; mimeType: SupportedImageMimeType }> {
  const targetMime =
    requestedFormat === 'auto' ? currentMime : requestedFormat;

  if (targetMime === currentMime && cleanBlob.type === currentMime) {
    return { blob: cleanBlob, mimeType: currentMime };
  }

  const stripped = await stripImageMetadata(cleanBlob, {
    targetMimeType: targetMime,
  });
  return { blob: stripped.blob, mimeType: stripped.mimeType };
}

/**
 * Synchronous user-gesture Blob URL download trigger compatible with both
 * Android Chrome and iOS Safari (avoids premature URL revocation during iOS
 * Safari's download confirmation prompt and cleans up all URLs cleanly).
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  attachPageHideCleanup();

  // Revoke any older download URLs first if the user triggers multiple downloads
  for (const prevUrl of [...pendingDownloadUrls]) {
    revokeDownloadUrl(prevUrl);
  }

  const url = URL.createObjectURL(blob);
  pendingDownloadUrls.add(url);

  const link = document.createElement('a');
  link.style.display = 'none';
  link.href = url;
  link.rel = 'noopener';

  if ('download' in HTMLAnchorElement.prototype) {
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } else {
    // Fallback for restricted in-app WebViews without <a download>
    window.open(url, '_blank', 'noopener');
  }

  window.setTimeout(() => {
    revokeDownloadUrl(url);
  }, DOWNLOAD_REVOKE_DELAY_MS);
}
