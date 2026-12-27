import type { WatermarkMeta } from '../watermarkRemover';

export function isConfirmedWatermarkDecision(item: {
  processedMeta?: WatermarkMeta | null;
}): boolean;

export function resolveProcessedStatusPresentation(item: {
  processedMeta?: WatermarkMeta | null;
}): {
  messageKey:
    | 'skipped'
    | 'visibleResidual'
    | 'possibleContentDamage'
    | 'mixedQualityWarning'
    | 'removed';
  tone: 'success' | 'warning';
};
