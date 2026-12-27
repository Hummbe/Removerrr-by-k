import React, { useState } from 'react';
import { Eye } from 'lucide-react';

interface ImagePreviewCardProps {
  originalUrl: string;
  processedUrl: string;
  width: number;
  height: number;
  alt: string;
}

export const ImagePreviewCard: React.FC<ImagePreviewCardProps> = ({
  originalUrl,
  processedUrl,
  width,
  height,
  alt,
}) => {
  const [toggleBefore, setToggleBefore] = useState(false);
  const [holdingBefore, setHoldingBefore] = useState(false);

  const showingBefore = holdingBefore || toggleBefore;

  const startHold = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    setHoldingBefore(true);
  };

  const endHold = () => {
    setHoldingBefore(false);
  };

  return (
    <div className="space-y-2.5">
      <div
        onPointerDown={startHold}
        onPointerUp={endHold}
        onPointerLeave={endHold}
        onPointerCancel={endHold}
        onContextMenu={(e) => e.preventDefault()}
        className="relative w-full min-h-[180px] overflow-hidden rounded-2xl border border-zinc-800/90 checkerboard-bg select-none touch-manipulation"
        style={{
          aspectRatio: width > 0 && height > 0 ? `${width} / ${height}` : '1 / 1',
          maxHeight: '54dvh',
        }}
      >
        <img
          src={showingBefore ? originalUrl : processedUrl}
          alt={showingBefore ? `${alt} (Original)` : `${alt} (Cleaned)`}
          draggable={false}
          className="h-full w-full object-contain pointer-events-none select-none"
        />

        {/* Top-left state pill */}
        <span
          className={`pointer-events-none absolute top-3 left-3 rounded-full px-2.5 py-1 text-[11px] font-semibold tracking-wide backdrop-blur-md border transition ${
            showingBefore
              ? 'bg-zinc-950/85 text-amber-300 border-amber-500/35'
              : 'bg-emerald-950/85 text-emerald-300 border-emerald-500/35'
          }`}
        >
          {showingBefore ? 'Before (Original)' : 'After (Cleaned)'}
        </span>

        {/* Bottom hint pill */}
        <span className="pointer-events-none absolute bottom-3 right-3 rounded-full bg-zinc-950/75 px-2.5 py-1 text-[10px] font-medium text-zinc-300 backdrop-blur-md border border-zinc-800/90">
          Hold image to compare
        </span>
      </div>

      {/* Simple Before / After Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[11px] text-zinc-500">
          {width}×{height} px
        </span>

        <button
          type="button"
          onClick={() => setToggleBefore((v) => !v)}
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition active:scale-[0.97] ${
            toggleBefore
              ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
              : 'border-zinc-800 bg-zinc-900 text-zinc-200 hover:border-zinc-700'
          }`}
        >
          <Eye className="h-3.5 w-3.5" />
          {toggleBefore ? 'Showing Before' : 'Compare Before / After'}
        </button>
      </div>
    </div>
  );
};
