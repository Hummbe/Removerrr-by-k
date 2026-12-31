import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  Check,
  CheckCircle2,
  Circle,
  Download,
  ImagePlus,
  Loader2,
  Plus,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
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
import { buildZipBlobSync, computeBlobCrc32 } from './lib/zipBuilder';

interface ActiveJob {
  id: string;
  file: File;
  name: string;
  originalUrl: string;
  processedUrl: string | null;
  processedBlob: Blob | null;
  processedCrc32: number | null;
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

function revokeJobUrls(target: ActiveJob | null): void {
  if (!target) return;
  URL.revokeObjectURL(target.originalUrl);
  if (target.processedUrl) URL.revokeObjectURL(target.processedUrl);
}

export function App() {
  const [jobs, setJobs] = useState<ActiveJob[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const jobsRef = useRef<ActiveJob[]>(jobs);
  jobsRef.current = jobs;

  const pendingQueueRef = useRef<ActiveJob[]>([]);
  const isProcessingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      for (const job of jobsRef.current) {
        revokeJobUrls(job);
      }
    };
  }, []);

  const selectedJob = useMemo(() => {
    if (jobs.length === 0) return null;
    return jobs.find((j) => j.id === selectedId) ?? jobs[0];
  }, [jobs, selectedId]);

  const drainQueue = useCallback(async () => {
    if (isProcessingRef.current) return;
    isProcessingRef.current = true;
    const generation = generationRef.current;

    try {
      while (pendingQueueRef.current.length > 0) {
        if (generationRef.current !== generation) break;

        const nextJob = pendingQueueRef.current.shift()!;
        // Skip if the user removed this item before its turn
        if (!jobsRef.current.some((j) => j.id === nextJob.id)) {
          continue;
        }

        const controller = new AbortController();
        abortControllerRef.current = controller;

        try {
          const result = await processImagePipeline(nextJob.file, {
            adaptiveMode: 'auto',
            outputFormat: 'auto',
            signal: controller.signal,
            onStageChange: (stage, message) => {
              if (generationRef.current !== generation) return;
              setJobs((prev) =>
                prev.map((entry) =>
                  entry.id === nextJob.id
                    ? { ...entry, stage, stageMessage: message }
                    : entry
                )
              );
            },
            onDebugUpdate: (patch) => {
              if (generationRef.current !== generation) return;
              setJobs((prev) =>
                prev.map((entry) =>
                  entry.id === nextJob.id
                    ? { ...entry, debug: { ...entry.debug, ...patch } }
                    : entry
                )
              );
            },
          });

          if (generationRef.current !== generation || controller.signal.aborted) {
            continue;
          }

          const processedCrc32 = await computeBlobCrc32(result.blob);
          if (generationRef.current !== generation || controller.signal.aborted) {
            continue;
          }

          const processedUrl = URL.createObjectURL(result.blob);
          setJobs((prev) => {
            const exists = prev.some((entry) => entry.id === nextJob.id);
            if (!exists) {
              URL.revokeObjectURL(processedUrl);
              return prev;
            }
            return prev.map((entry) => {
              if (entry.id !== nextJob.id) return entry;
              if (entry.processedUrl) URL.revokeObjectURL(entry.processedUrl);
              return {
                ...entry,
                width: result.width || entry.width,
                height: result.height || entry.height,
                processedUrl,
                processedBlob: result.blob,
                processedCrc32,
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
          });
        } catch (err) {
          if (
            generationRef.current !== generation ||
            (err instanceof Error && err.name === 'AbortError')
          ) {
            continue;
          }
          const exactMessage =
            err instanceof Error ? err.message : String(err || 'Failed to process image');
          setJobs((prev) =>
            prev.map((entry) =>
              entry.id === nextJob.id
                ? {
                    ...entry,
                    stage: 'error',
                    stageMessage: 'Failed',
                    error: exactMessage,
                    debug: { ...entry.debug, errorMessage: exactMessage },
                  }
                : entry
            )
          );
        }
      }
    } finally {
      abortControllerRef.current = null;
      isProcessingRef.current = false;
    }
  }, []);

  const enqueueFiles = useCallback(
    (incoming: File[]) => {
      if (incoming.length === 0) return;

      const validFiles: File[] = [];
      const errors: string[] = [];

      for (const file of incoming) {
        const err = validateImageFile(file);
        if (err) {
          errors.push(err);
        } else {
          validFiles.push(file);
        }
      }

      if (errors.length > 0) {
        setValidationError(
          errors.length === 1
            ? errors[0]
            : `${errors.length} unsupported file(s) skipped. Only PNG, JPG, and WebP images are supported.`
        );
      } else {
        setValidationError(null);
      }

      if (validFiles.length === 0) return;

      const created: ActiveJob[] = validFiles.map((file) => {
        const fallbackName = `image-${Date.now()}.png`;
        const fileName = file.name || fallbackName;
        return {
          id: createId(),
          file,
          name: fileName,
          originalUrl: URL.createObjectURL(file),
          processedUrl: null,
          processedBlob: null,
          processedCrc32: null,
          outputMimeType: normalizeSupportedMimeType(file),
          width: 0,
          height: 0,
          stage: 'idle',
          stageMessage: 'Queued',
          error: null,
          meta: null,
          inputMetadata: null,
          outputMetadata: null,
          debug: {
            inputName: fileName,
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
      });

      const nextJobs = [...jobsRef.current, ...created];
      jobsRef.current = nextJobs;
      setJobs(nextJobs);
      setSelectedId((prev) => prev ?? created[0].id);

      pendingQueueRef.current.push(...created);
      void drainQueue();
    },
    [drainQueue]
  );

  // Support clipboard paste on desktop (single or multiple images)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        if (items[i].kind === 'file') {
          const file = items[i].getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length > 0) {
        enqueueFiles(files);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [enqueueFiles]);

  const handleReset = () => {
    generationRef.current += 1;
    pendingQueueRef.current = [];
    abortControllerRef.current?.abort();
    for (const job of jobsRef.current) {
      revokeJobUrls(job);
    }
    jobsRef.current = [];
    setJobs([]);
    setSelectedId(null);
    setValidationError(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleRemoveJob = (id: string) => {
    const target = jobsRef.current.find((j) => j.id === id) ?? null;
    if (target) {
      revokeJobUrls(target);
    }
    pendingQueueRef.current = pendingQueueRef.current.filter((j) => j.id !== id);
    const next = jobsRef.current.filter((j) => j.id !== id);
    jobsRef.current = next;
    setJobs(next);
    if (selectedId === id) {
      setSelectedId(next[0]?.id ?? null);
    }
  };

  const handleDownloadSingle = (targetJob: ActiveJob | null) => {
    if (
      !targetJob ||
      targetJob.stage !== 'done' ||
      !targetJob.processedBlob ||
      targetJob.processedBlob === targetJob.file
    ) {
      setValidationError(
        'Processed output Blob is unavailable. Please re-process the image.'
      );
      return;
    }

    triggerBlobDownload(
      targetJob.processedBlob,
      buildCleanFilename(targetJob.name, targetJob.outputMimeType)
    );
  };

  const handleDownloadAll = () => {
    const readyJobs = jobsRef.current.filter(
      (j) =>
        j.stage === 'done' &&
        j.processedBlob !== null &&
        j.processedBlob !== j.file &&
        j.processedCrc32 !== null
    );

    if (readyJobs.length === 0) {
      setValidationError('No processed images are ready to download yet.');
      return;
    }

    if (readyJobs.length === 1) {
      handleDownloadSingle(readyJobs[0]);
      return;
    }

    const zipBlob = buildZipBlobSync(
      readyJobs.map((j) => ({
        filename: buildCleanFilename(j.name, j.outputMimeType),
        blob: j.processedBlob!,
        crc32: j.processedCrc32!,
      }))
    );

    triggerBlobDownload(zipBlob, `cleaned-images-${readyJobs.length}.zip`);
  };

  const doneCount = jobs.filter((j) => j.stage === 'done').length;
  const errorCount = jobs.filter((j) => j.stage === 'error').length;
  const isBatchMode = jobs.length > 1;
  const anyProcessing = jobs.some(
    (j) =>
      j.stage === 'idle' ||
      j.stage === 'removing_watermark' ||
      j.stage === 'removing_metadata'
  );

  const step1State: 'pending' | 'active' | 'done' | 'error' = !selectedJob
    ? 'pending'
    : selectedJob.stage === 'removing_watermark'
      ? 'active'
      : selectedJob.stage === 'removing_metadata' || selectedJob.stage === 'done'
        ? 'done'
        : selectedJob.stage === 'error'
          ? 'error'
          : 'pending';

  const step2State: 'pending' | 'active' | 'done' | 'error' = !selectedJob
    ? 'pending'
    : selectedJob.stage === 'removing_metadata'
      ? 'active'
      : selectedJob.stage === 'done'
        ? 'done'
        : selectedJob.stage === 'error'
          ? 'error'
          : 'pending';

  const beforeMetaCount = countMetadataTags(selectedJob?.inputMetadata ?? null);
  const afterMetaCount = countMetadataTags(selectedJob?.outputMetadata ?? null);
  const watermarkStatus = selectedJob?.meta
    ? getWatermarkStatusPresentation(selectedJob.meta)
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
        const files = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
        if (files.length > 0) enqueueFiles(files);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length > 0) enqueueFiles(files);
          e.target.value = '';
        }}
      />

      {/* Centered Mobile-First App Shell (max 480px) */}
      <div className="mx-auto w-full max-w-[480px] flex-1 flex flex-col px-4 pt-5 pb-40">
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
            <span className="break-words min-w-0">{validationError}</span>
            <button
              type="button"
              onClick={() => setValidationError(null)}
              className="shrink-0 font-medium text-amber-300 underline"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Initial Upload Area */}
        {jobs.length === 0 ? (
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
                  Tap to choose photo(s)
                </p>
                <p className="text-xs text-zinc-400">
                  Select 1 or multiple images • Drag &amp; drop on desktop
                </p>
              </div>

              <span className="inline-flex items-center rounded-full bg-emerald-500 px-5 py-2.5 text-xs font-semibold text-zinc-950 shadow-lg shadow-emerald-500/20">
                Select Images
              </span>

              <span className="text-[11px] text-zinc-500">
                PNG, JPG, WebP • 100% private, zero server uploads
              </span>
            </button>
          </main>
        ) : (
          <main className="space-y-4">
            {/* Multi-Image Batch Strip (shown when 2+ images selected) */}
            {isBatchMode && (
              <section
                aria-label="Selected images queue"
                className="rounded-2xl border border-zinc-800/90 bg-zinc-900/65 p-3 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="font-medium text-zinc-200">
                    {anyProcessing ? (
                      <span className="inline-flex items-center gap-1.5">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                        Processing {Math.min(doneCount + errorCount + 1, jobs.length)} of{' '}
                        {jobs.length}…
                      </span>
                    ) : (
                      <span>
                        <span className="font-mono text-emerald-400">
                          {doneCount}/{jobs.length}
                        </span>{' '}
                        cleaned
                        {errorCount > 0 ? (
                          <span className="text-rose-400"> ({errorCount} failed)</span>
                        ) : null}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 active:scale-[0.97]"
                  >
                    <Plus className="h-3 w-3" />
                    Add
                  </button>
                </div>

                {/* Horizontal thumbnail selector */}
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {jobs.map((item) => {
                    const active = selectedJob?.id === item.id;
                    const busy =
                      item.stage === 'removing_watermark' ||
                      item.stage === 'removing_metadata';
                    return (
                      <div
                        key={item.id}
                        className={`relative shrink-0 w-16 rounded-xl border p-1 transition ${
                          active
                            ? 'border-emerald-400 bg-emerald-500/10'
                            : 'border-zinc-800 bg-zinc-950/70'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedId(item.id)}
                          className="block w-full text-left"
                        >
                          <div className="relative h-12 w-full overflow-hidden rounded-lg bg-zinc-900">
                            <img
                              src={item.processedUrl || item.originalUrl}
                              alt={item.name}
                              className="h-full w-full object-cover"
                            />
                            {busy && (
                              <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/70">
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
                              </div>
                            )}
                            {item.stage === 'done' && (
                              <span className="absolute bottom-0.5 right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-emerald-500 text-zinc-950">
                                <Check className="h-2.5 w-2.5 stroke-[3]" />
                              </span>
                            )}
                            {item.stage === 'error' && (
                              <span className="absolute bottom-0.5 right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-rose-500 text-white">
                                <AlertCircle className="h-2.5 w-2.5" />
                              </span>
                            )}
                          </div>
                          <p className="mt-1 truncate text-[9px] text-zinc-300">
                            {item.name}
                          </p>
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove ${item.name}`}
                          onClick={() => handleRemoveJob(item.id)}
                          className="absolute -top-1.5 -right-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-white"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Selected Image Live 2-Step Progress Tracker */}
            {selectedJob && (
              <>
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
                            : 'Queued'}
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
                {selectedJob.stage === 'done' && selectedJob.processedUrl ? (
                  <div className="space-y-3">
                    <ImagePreviewCard
                      originalUrl={selectedJob.originalUrl}
                      processedUrl={selectedJob.processedUrl}
                      width={selectedJob.width}
                      height={selectedJob.height}
                      alt={selectedJob.name}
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

                      {selectedJob.totalMs !== null && (
                        <span className="ml-auto font-mono text-[11px] text-zinc-500">
                          {selectedJob.totalMs} ms
                        </span>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="relative flex min-h-[260px] w-full items-center justify-center overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900/60">
                    <img
                      src={selectedJob.originalUrl}
                      alt={selectedJob.name}
                      className="max-h-[50dvh] w-full object-contain opacity-35"
                    />
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-zinc-950/60 px-5 text-center backdrop-blur-xs">
                      {selectedJob.stage === 'error' ? (
                        <>
                          <AlertCircle className="h-8 w-8 text-rose-400" />
                          <p className="text-sm font-semibold text-rose-200 break-words max-w-full">
                            {selectedJob.error || 'Could not process this image'}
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
                            {selectedJob.stageMessage}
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
                    <span>{selectedJob.stage}</span>
                  </div>

                  <div className="space-y-1 break-words">
                    <p>
                      <span className="text-zinc-500">1. Input: </span>
                      <span>
                        {selectedJob.debug.inputName} | {selectedJob.debug.inputMimeType} |{' '}
                        {formatKb(selectedJob.debug.inputSizeBytes)}
                      </span>
                    </p>
                    <p>
                      <span className="text-zinc-500">2. Decoded: </span>
                      <span>
                        {selectedJob.debug.naturalWidth && selectedJob.debug.naturalHeight
                          ? `${selectedJob.debug.naturalWidth} × ${selectedJob.debug.naturalHeight}`
                          : '—'}
                      </span>
                    </p>
                    <p>
                      <span className="text-zinc-500">3. Stage 1: </span>
                      <span>
                        maskLoaded={String(selectedJob.debug.maskLoaded ?? 'pending')} |
                        detected=
                        {selectedJob.debug.watermarkDetected === null
                          ? 'pending'
                          : selectedJob.debug.watermarkDetected
                            ? `yes (${selectedJob.debug.watermarkSource ?? 'matched'})`
                            : `no (${selectedJob.debug.watermarkSkipReason ?? 'none'})`}{' '}
                        | modifiedPixels=
                        {selectedJob.debug.modifiedPixels !== null
                          ? selectedJob.debug.modifiedPixels.toLocaleString()
                          : '—'}
                      </span>
                    </p>
                    <p>
                      <span className="text-zinc-500">4. Stage 2: </span>
                      <span>
                        outputSize={formatKb(selectedJob.debug.outputSizeBytes)} | outputMime=
                        {selectedJob.debug.outputMimeType ?? '—'}
                      </span>
                    </p>
                    <p>
                      <span className="text-zinc-500">5. Error: </span>
                      <span
                        className={
                          selectedJob.debug.errorMessage
                            ? 'text-rose-400'
                            : 'text-emerald-400'
                        }
                      >
                        {selectedJob.debug.errorMessage ?? 'none'}
                      </span>
                    </p>
                  </div>
                </section>
              </>
            )}
          </main>
        )}
      </div>

      {/* Fixed-Bottom Native Mobile Action Bar */}
      {jobs.length > 0 && (doneCount > 0 || !anyProcessing) && (
        <div className="fixed bottom-0 inset-x-0 z-30 border-t border-zinc-800/90 bg-zinc-950/90 backdrop-blur-xl">
          <div className="mx-auto w-full max-w-[480px] px-4 pt-3 pb-[max(0.875rem,env(safe-area-inset-bottom))] space-y-2">
            {doneCount > 0 && (
              <button
                type="button"
                onClick={isBatchMode ? handleDownloadAll : () => handleDownloadSingle(selectedJob)}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-emerald-500 px-4 text-sm font-bold text-zinc-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-400 active:scale-[0.98] transition"
              >
                {isBatchMode ? (
                  <>
                    <Archive className="h-4 w-4 stroke-[2.4]" />
                    <span>
                      Download All ({doneCount}
                      {anyProcessing ? `/${jobs.length}` : ''})
                    </span>
                  </>
                ) : (
                  <>
                    <Download className="h-4 w-4 stroke-[2.4]" />
                    <span>Download Image</span>
                  </>
                )}
              </button>
            )}

            <div className="flex items-center gap-2">
              {isBatchMode && selectedJob?.stage === 'done' && (
                <button
                  type="button"
                  onClick={() => handleDownloadSingle(selectedJob)}
                  className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 active:scale-[0.98] transition"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Save This</span>
                </button>
              )}

              {!isBatchMode && (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 active:scale-[0.98] transition"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add More</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleReset}
                className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 active:scale-[0.98] transition"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{isBatchMode ? 'Start New Batch' : 'Process Another Image'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
