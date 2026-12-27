import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Download,
  ImagePlus,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { ImagePreviewCard } from './components/ImagePreviewCard';
import {
  buildCleanFilename,
  triggerBlobDownload,
} from './lib/imageExport';
import {
  normalizeSupportedMimeType,
  processImagePipeline,
  type PipelineDebugInfo,
  type PipelineStage,
} from './lib/imagePipeline';
import type {
  MetadataScanReport,
  SupportedImageMimeType,
} from './lib/metadataStripper';
import {
  getWatermarkStatusPresentation,
  type WatermarkMeta,
} from './lib/watermarkRemover';

interface ActiveJob {
  id: string;
  file: File;
  name: string;
  originalUrl: string;
  processedUrl: string | null;
  processedBlob: Blob | null;
  outputMimeType: SupportedImageMimeType;
  width: number;
  height: number;
  stage: PipelineStage;
  stageMessage: string;
  error: string | null;
  meta: WatermarkMeta | null;
  inputMetadata: MetadataScanReport | null;
  outputMetadata: MetadataScanReport | null;
  debug: PipelineDebugInfo;
  totalMs: number | null;
}

const ACCEPTED_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

function validateImageFile(file: File): string | null {
  if (file.size === 0) {
    return `"${file.name || 'Selected file'}" is empty. Please choose a valid PNG, JPG, or WebP image.`;
  }

  const lowerType = file.type.toLowerCase();
  if (ACCEPTED_MIME.has(lowerType)) {
    return null;
  }

  // Some browsers/OS file pickers omit file.type; check extension only when type is empty
  if (!lowerType && /\.(png|jpe?g|webp)$/i.test(file.name)) {
    return null;
  }

  const label = file.name ? `"${file.name}"` : 'This file';
  if (lowerType.startsWith('image/')) {
    return `${label} uses an unsupported image format (${lowerType.replace('image/', '').toUpperCase()}). Please choose a PNG, JPG, or WebP photo.`;
  }

  return `${label} is not a supported image. Please select a PNG, JPG, or WebP photo.`;
}

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function countMetadataTags(report: MetadataScanReport | null): number {
  if (!report) return 0;
  return report.foundTags.length + report.chunkFindings.length;
}

function formatKb(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—';
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function App() {
  const [job, setJob] = useState<ActiveJob | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const jobRef = useRef<ActiveJob | null>(job);
  jobRef.current = job;
  const abortControllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);

  const revokeJobUrls = (target: ActiveJob | null) => {
    if (!target) return;
    URL.revokeObjectURL(target.originalUrl);
    if (target.processedUrl) URL.revokeObjectURL(target.processedUrl);
  };

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      revokeJobUrls(jobRef.current);
    };
  }, []);

  const startProcessingFile = useCallback(async (file: File) => {
    const fileError = validateImageFile(file);
    if (fileError) {
      setValidationError(fileError);
      return;
    }

    setValidationError(null);
    generationRef.current += 1;
    const generation = generationRef.current;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    revokeJobUrls(jobRef.current);

    const originalUrl = URL.createObjectURL(file);
    const initialJob: ActiveJob = {
      id: createId(),
      file,
      name: file.name || `image-${Date.now()}.png`,
      originalUrl,
      processedUrl: null,
      processedBlob: null,
      outputMimeType: normalizeSupportedMimeType(file),
      width: 0,
      height: 0,
      stage: 'removing_watermark',
      stageMessage: 'Removing Gemini watermark…',
      error: null,
      meta: null,
      inputMetadata: null,
      outputMetadata: null,
      debug: {
        inputName: file.name || `image-${Date.now()}.png`,
        inputMimeType: file.type || '(empty)',
        inputSizeBytes: file.size,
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
      },
      totalMs: null,
    };

    setJob(initialJob);

    try {
      const result = await processImagePipeline(file, {
        adaptiveMode: 'auto',
        outputFormat: 'auto',
        signal: controller.signal,
        onStageChange: (stage, message) => {
          if (generationRef.current !== generation) return;
          setJob((prev) =>
            prev && prev.id === initialJob.id
              ? { ...prev, stage, stageMessage: message }
              : prev
          );
        },
        onDebugUpdate: (patch) => {
          if (generationRef.current !== generation) return;
          setJob((prev) =>
            prev && prev.id === initialJob.id
              ? { ...prev, debug: { ...prev.debug, ...patch } }
              : prev
          );
        },
      });

      if (generationRef.current !== generation || controller.signal.aborted) {
        return;
      }

      const processedUrl = URL.createObjectURL(result.blob);
      setJob((prev) => {
        if (!prev || prev.id !== initialJob.id) {
          URL.revokeObjectURL(processedUrl);
          return prev;
        }
        return {
          ...prev,
          width: result.width || prev.width,
          height: result.height || prev.height,
          processedUrl,
          processedBlob: result.blob,
          outputMimeType: result.mimeType,
          stage: 'done',
          stageMessage: 'Completed',
          meta: result.watermarkMeta,
          inputMetadata: result.inputMetadata,
          outputMetadata: result.outputMetadata,
          debug: result.debug,
          totalMs: result.timings.totalMs,
        };
      });
    } catch (err) {
      if (
        generationRef.current !== generation ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }
      const exactMessage =
        err instanceof Error ? err.message : String(err || 'Failed to process image');
      setJob((prev) =>
        prev && prev.id === initialJob.id
          ? {
              ...prev,
              stage: 'error',
              stageMessage: 'Failed',
              error: exactMessage,
              debug: { ...prev.debug, errorMessage: exactMessage },
            }
          : prev
      );
    }
  }, []);

  // Support clipboard paste on desktop
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].kind === 'file') {
          const file = items[i].getAsFile();
          if (file) {
            void startProcessingFile(file);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [startProcessingFile]);

  const handleReset = () => {
    generationRef.current += 1;
    abortControllerRef.current?.abort();
    revokeJobUrls(jobRef.current);
    setJob(null);
    setValidationError(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleDownload = () => {
    if (
      !job ||
      job.stage !== 'done' ||
      !job.processedBlob ||
      job.processedBlob === job.file
    ) {
      setValidationError(
        'Processed output Blob is unavailable. Please re-process the image.'
      );
      return;
    }

    triggerBlobDownload(
      job.processedBlob,
      buildCleanFilename(job.name, job.outputMimeType)
    );
  };

  const step1State: 'pending' | 'active' | 'done' | 'error' = !job
    ? 'pending'
    : job.stage === 'removing_watermark' || job.stage === 'idle'
      ? 'active'
      : job.stage === 'removing_metadata' || job.stage === 'done'
        ? 'done'
        : 'error';

  const step2State: 'pending' | 'active' | 'done' | 'error' = !job
    ? 'pending'
    : job.stage === 'removing_metadata'
      ? 'active'
      : job.stage === 'done'
        ? 'done'
        : job.stage === 'error'
          ? 'error'
          : 'pending';

  const beforeMetaCount = countMetadataTags(job?.inputMetadata ?? null);
  const afterMetaCount = countMetadataTags(job?.outputMetadata ?? null);
  const watermarkStatus = job?.meta
    ? getWatermarkStatusPresentation(job.meta)
    : null;

  const metadataBadgeText =
    beforeMetaCount > 0
      ? `${beforeMetaCount} metadata tag${beforeMetaCount === 1 ? '' : 's'} removed (${beforeMetaCount} → ${afterMetaCount})`
      : `0 metadata tags remaining (verified clean)`;

  return (
    <div
      className="min-h-dvh w-full overflow-x-clip bg-zinc-950 text-zinc-100 flex flex-col"
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        const file = e.dataTransfer.files?.[0];
        if (file) void startProcessingFile(file);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void startProcessingFile(file);
          e.target.value = '';
        }}
      />

      {/* Centered Mobile-First App Shell (max 480px) */}
      <div className="mx-auto w-full max-w-[480px] flex-1 flex flex-col px-4 pt-5 pb-36">
        {/* Header */}
        <header className="mb-5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 to-cyan-500 text-zinc-950 shadow-sm shadow-emerald-500/25">
              <Sparkles className="h-4 w-4 stroke-[2.4]" />
            </div>
            <h1 className="text-lg font-bold tracking-tight text-white">
              Removerrrr By K
            </h1>
          </div>
          <p className="mt-1.5 text-xs text-zinc-400 leading-snug">
            Removes watermarks and strips metadata automatically in your browser.
          </p>
        </header>

        {validationError && (
          <div className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
            <span>{validationError}</span>
            <button
              type="button"
              onClick={() => setValidationError(null)}
              className="font-medium text-amber-300 underline"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Initial Upload Area */}
        {!job ? (
          <main className="flex-1 flex flex-col justify-center pb-10">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`group flex w-full min-h-[290px] flex-col items-center justify-center gap-4 rounded-3xl border-2 border-dashed p-6 text-center transition active:scale-[0.99] ${
                dragActive
                  ? 'border-emerald-400 bg-emerald-500/10'
                  : 'border-zinc-800 bg-zinc-900/55 hover:border-emerald-500/50 hover:bg-zinc-900/80'
              }`}
            >
              <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-zinc-800/90 text-emerald-400 ring-1 ring-white/10 transition group-hover:scale-105 group-hover:bg-emerald-500/15">
                <ImagePlus className="h-8 w-8" />
              </div>

              <div className="space-y-1.5">
                <p className="text-base font-semibold text-white">
                  Tap to choose a photo
                </p>
                <p className="text-xs text-zinc-400">
                  Opens photo gallery on mobile • Drag &amp; drop on desktop
                </p>
              </div>

              <span className="inline-flex items-center rounded-full bg-emerald-500 px-5 py-2.5 text-xs font-semibold text-zinc-950 shadow-lg shadow-emerald-500/20">
                Select Image
              </span>

              <span className="text-[11px] text-zinc-500">
                PNG, JPG, WebP • 100% private, zero server uploads
              </span>
            </button>
          </main>
        ) : (
          <main className="space-y-4">
            {/* Live 2-Step Progress Tracker */}
            <section
              aria-label="Processing progress"
              className="rounded-2xl border border-zinc-800/90 bg-zinc-900/65 p-3.5 space-y-2.5"
            >
              {/* Step 1: Remove watermark */}
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  {step1State === 'active' ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-400" />
                  ) : step1State === 'done' ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                  ) : step1State === 'error' ? (
                    <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                  ) : (
                    <Circle className="h-4 w-4 shrink-0 text-zinc-600" />
                  )}
                  <span
                    className={`text-sm font-medium ${
                      step1State === 'done' || step1State === 'active'
                        ? 'text-zinc-100'
                        : 'text-zinc-400'
                    }`}
                  >
                    1. Remove watermark
                  </span>
                </div>
                <span className="text-[11px] font-medium text-zinc-400">
                  {step1State === 'active'
                    ? 'Running…'
                    : step1State === 'done'
                      ? watermarkStatus?.confirmed
                        ? 'Cleaned'
                        : 'Checked'
                      : step1State === 'error'
                        ? 'Failed'
                        : 'Pending'}
                </span>
              </div>

              {/* Step 2: Remove metadata */}
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  {step2State === 'active' ? (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-400" />
                  ) : step2State === 'done' ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                  ) : step2State === 'error' ? (
                    <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                  ) : (
                    <Circle className="h-4 w-4 shrink-0 text-zinc-600" />
                  )}
                  <span
                    className={`text-sm font-medium ${
                      step2State === 'done' || step2State === 'active'
                        ? 'text-zinc-100'
                        : 'text-zinc-500'
                    }`}
                  >
                    2. Remove metadata
                  </span>
                </div>
                <span className="text-[11px] font-medium text-zinc-400">
                  {step2State === 'active'
                    ? 'Stripping…'
                    : step2State === 'done'
                      ? 'Verified 0'
                      : step2State === 'error'
                        ? 'Failed'
                        : 'Waiting'}
                </span>
              </div>
            </section>

            {/* Processing / Error / Finished Preview */}
            {job.stage === 'done' && job.processedUrl ? (
              <div className="space-y-3">
                <ImagePreviewCard
                  originalUrl={job.originalUrl}
                  processedUrl={job.processedUrl}
                  width={job.width}
                  height={job.height}
                  alt={job.name}
                />

                {/* Metadata Confirmation & Watermark Status Badges */}
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="inline-flex max-w-full items-center gap-1.5 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300">
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                    <span className="break-words">{metadataBadgeText}</span>
                  </span>

                  {watermarkStatus && (
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium ${
                        watermarkStatus.tone === 'success'
                          ? 'border-zinc-800 bg-zinc-900 text-zinc-200'
                          : watermarkStatus.tone === 'warning'
                            ? 'border-amber-500/30 bg-amber-500/10 text-amber-200'
                            : 'border-zinc-800 bg-zinc-900 text-zinc-400'
                      }`}
                    >
                      {watermarkStatus.label}
                    </span>
                  )}

                  {job.totalMs !== null && (
                    <span className="ml-auto font-mono text-[11px] text-zinc-500">
                      {job.totalMs} ms
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="relative flex min-h-[260px] w-full items-center justify-center overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900/60">
                <img
                  src={job.originalUrl}
                  alt={job.name}
                  className="max-h-[50dvh] w-full object-contain opacity-35"
                />
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-zinc-950/60 px-5 text-center backdrop-blur-xs">
                  {job.stage === 'error' ? (
                    <>
                      <AlertCircle className="h-8 w-8 text-rose-400" />
                      <p className="text-sm font-semibold text-rose-200">
                        {job.error || 'Could not process this image'}
                      </p>
                      <button
                        type="button"
                        onClick={handleReset}
                        className="mt-1 inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Process Another Image
                      </button>
                    </>
                  ) : (
                    <>
                      <Loader2 className="h-8 w-8 animate-spin text-emerald-400" />
                      <p className="text-xs font-semibold text-white">
                        {job.stageMessage}
                      </p>
                    </>
                  )}
                </div>
              </div>
            )}

            {/* Temporary Mobile Debug Log Box */}
            <section
              aria-label="Debug Log"
              className="rounded-2xl border border-zinc-800 bg-zinc-900/75 p-3 font-mono text-[11px] leading-relaxed text-zinc-300 space-y-1.5"
            >
              <div className="flex items-center justify-between border-b border-zinc-800 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                <span>Debug Log (Temp)</span>
                <span>{job.stage}</span>
              </div>

              <div className="space-y-1 break-words">
                <p>
                  <span className="text-zinc-500">1. Input: </span>
                  <span>
                    {job.debug.inputName} | {job.debug.inputMimeType} |{' '}
                    {formatKb(job.debug.inputSizeBytes)}
                  </span>
                </p>
                <p>
                  <span className="text-zinc-500">2. Decoded: </span>
                  <span>
                    {job.debug.naturalWidth && job.debug.naturalHeight
                      ? `${job.debug.naturalWidth} × ${job.debug.naturalHeight}`
                      : '—'}
                  </span>
                </p>
                <p>
                  <span className="text-zinc-500">3. Stage 1: </span>
                  <span>
                    maskLoaded={String(job.debug.maskLoaded ?? 'pending')} |
                    detected=
                    {job.debug.watermarkDetected === null
                      ? 'pending'
                      : job.debug.watermarkDetected
                        ? `yes (${job.debug.watermarkSource ?? 'matched'})`
                        : `no (${job.debug.watermarkSkipReason ?? 'none'})`}{' '}
                    | modifiedPixels=
                    {job.debug.modifiedPixels !== null
                      ? job.debug.modifiedPixels.toLocaleString()
                      : '—'}
                  </span>
                </p>
                <p>
                  <span className="text-zinc-500">4. Stage 2: </span>
                  <span>
                    outputSize={formatKb(job.debug.outputSizeBytes)} | outputMime=
                    {job.debug.outputMimeType ?? '—'}
                  </span>
                </p>
                <p>
                  <span className="text-zinc-500">5. Error: </span>
                  <span
                    className={
                      job.debug.errorMessage ? 'text-rose-400' : 'text-emerald-400'
                    }
                  >
                    {job.debug.errorMessage ?? 'none'}
                  </span>
                </p>
              </div>
            </section>
          </main>
        )}
      </div>

      {/* Fixed-Bottom Native Mobile Action Bar when finished */}
      {job?.stage === 'done' && (
        <div className="fixed bottom-0 inset-x-0 z-30 border-t border-zinc-800/90 bg-zinc-950/90 backdrop-blur-xl">
          <div className="mx-auto w-full max-w-[480px] px-4 pt-3 pb-[max(0.875rem,env(safe-area-inset-bottom))] space-y-2">
            <button
              type="button"
              onClick={handleDownload}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-emerald-500 px-4 text-sm font-bold text-zinc-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-400 active:scale-[0.98] transition"
            >
              <Download className="h-4 w-4 stroke-[2.4]" />
              Download Image
            </button>

            <button
              type="button"
              onClick={handleReset}
              className="flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900 px-4 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 active:scale-[0.98] transition"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Process Another Image
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
