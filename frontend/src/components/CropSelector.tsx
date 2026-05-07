/**
 * Drag-to-rectangle overlay on top of the player frame for crop search.
 *
 * The user clicks "Find similar region" on a frame; this component
 * renders a transparent overlay sized to the underlying player and
 * captures pointer events to draw a normalized 0..1 bbox. Pressing
 * Enter (or clicking Search) commits the bbox to a parent callback;
 * Esc cancels.
 *
 * Normalized coordinates so the bbox survives backend re-crop on the
 * source proxy regardless of player display size.
 */
import { useEffect, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";

import { Button } from "@/components/Button";
import { cn } from "@/lib/cn";

export interface NormalizedBbox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Props {
  /** Pixel width / height of the player frame this overlays. */
  width: number;
  height: number;
  /** Submit handler — called when the user commits a bbox. */
  onSearch: (bbox: NormalizedBbox | null) => void;
  /** Cancel handler — close the overlay without searching. */
  onCancel: () => void;
  /** When ``true`` the Search button shows a spinner. */
  isSearching?: boolean;
}

interface RectPx {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function CropSelector({
  width,
  height,
  onSearch,
  onCancel,
  isSearching,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<RectPx | null>(null);
  const [committed, setCommitted] = useState<RectPx | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
      if (e.key === "Enter" && (committed || drag)) {
        e.preventDefault();
        const r = committed ?? drag;
        if (!r) return;
        onSearch(toBbox(r, width, height));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [committed, drag, onCancel, onSearch, width, height]);

  function localPos(ev: React.PointerEvent): { x: number; y: number } {
    const el = ref.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  function onPointerDown(ev: React.PointerEvent) {
    if (isSearching) return;
    const p = localPos(ev);
    setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
    setCommitted(null);
    (ev.target as HTMLElement).setPointerCapture?.(ev.pointerId);
  }

  function onPointerMove(ev: React.PointerEvent) {
    if (!drag) return;
    const p = localPos(ev);
    setDrag({ ...drag, x1: p.x, y1: p.y });
  }

  function onPointerUp(ev: React.PointerEvent) {
    if (!drag) return;
    const p = localPos(ev);
    const final = { ...drag, x1: p.x, y1: p.y };
    setDrag(null);
    if (Math.abs(final.x1 - final.x0) > 4 && Math.abs(final.y1 - final.y0) > 4) {
      setCommitted(final);
    }
  }

  const visible = drag ?? committed;

  return (
    <div
      ref={ref}
      className="absolute inset-0 cursor-crosshair select-none"
      style={{ width, height }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    >
      {/* Dim the area outside the rect using four panels so the inside
          stays crystal clear. */}
      {visible && <RectMask rect={normalize(visible)} width={width} height={height} />}
      {!visible && (
        <div className="absolute inset-0 bg-black/35 flex items-center justify-center">
          <p className="text-white text-prose-sm font-medium drop-shadow">
            Drag to draw a region · <kbd className="font-mono text-prose-xs px-1 bg-black/60 rounded">Esc</kbd>{" "}
            to cancel
          </p>
        </div>
      )}

      <div
        className="absolute top-2 right-2 flex items-center gap-2"
        // Stop pointer events on the toolbar from reaching the parent overlay's
        // drag handlers — without this, clicking Search/Cancel registers a
        // pointerdown on the parent which clears the committed rect, and the
        // subsequent click sees nothing to search.
        onPointerDown={(e) => e.stopPropagation()}
        onPointerMove={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
      >
        <Button
          variant="primary"
          size="sm"
          disabled={!committed && !drag}
          onClick={() => {
            const r = committed ?? drag;
            if (r) onSearch(toBbox(r, width, height));
          }}
        >
          {isSearching ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <span>Search this region</span>
          )}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onCancel}
          aria-label="Cancel crop selection"
        >
          <X size={12} />
        </Button>
      </div>

      {/* Hint when committed: tell user how to refine. */}
      {committed && !drag && (
        <div className="absolute bottom-2 left-2 text-white text-prose-xs bg-black/60 rounded px-2 py-1">
          Drag again to redraw · <kbd className="font-mono text-prose-xs">Enter</kbd> to confirm
        </div>
      )}
    </div>
  );
}

function normalize(r: RectPx): RectPx {
  const [x0, x1] = r.x0 < r.x1 ? [r.x0, r.x1] : [r.x1, r.x0];
  const [y0, y1] = r.y0 < r.y1 ? [r.y0, r.y1] : [r.y1, r.y0];
  return { x0, y0, x1, y1 };
}

function toBbox(r: RectPx, width: number, height: number): NormalizedBbox {
  const n = normalize(r);
  return {
    x: Math.max(0, Math.min(1, n.x0 / width)),
    y: Math.max(0, Math.min(1, n.y0 / height)),
    w: Math.max(0, Math.min(1, (n.x1 - n.x0) / width)),
    h: Math.max(0, Math.min(1, (n.y1 - n.y0) / height)),
  };
}

function RectMask({
  rect,
  width,
  height,
}: {
  rect: RectPx;
  width: number;
  height: number;
}) {
  // Four black-tint rectangles around the selection. Border on the
  // selection itself so the eye lands on it.
  return (
    <>
      <div
        className="absolute bg-black/40"
        style={{ left: 0, top: 0, width, height: rect.y0 }}
      />
      <div
        className="absolute bg-black/40"
        style={{ left: 0, top: rect.y1, width, height: height - rect.y1 }}
      />
      <div
        className="absolute bg-black/40"
        style={{ left: 0, top: rect.y0, width: rect.x0, height: rect.y1 - rect.y0 }}
      />
      <div
        className="absolute bg-black/40"
        style={{
          left: rect.x1,
          top: rect.y0,
          width: width - rect.x1,
          height: rect.y1 - rect.y0,
        }}
      />
      <div
        className={cn(
          "absolute border-2 border-accent ring-2 ring-accent/30 pointer-events-none",
        )}
        style={{
          left: rect.x0,
          top: rect.y0,
          width: rect.x1 - rect.x0,
          height: rect.y1 - rect.y0,
        }}
      />
    </>
  );
}
