/**
 * Per-video marker summary shown on the incident detail page.
 *
 * Renders a short mini-timeline strip with one tick per marker (full-height
 * line for points, mid-band fill for segments) plus a count breakdown and the
 * set of categories present. Clicking a tick navigates into the video review
 * page seeking to that frame; clicking blank space on the strip seeks to the
 * approximate frame.
 */
import { useEffect, useMemo, useRef } from "react";
import { useNavigate } from "react-router-dom";
import * as Tooltip from "@radix-ui/react-tooltip";

import { useMarkerCategories, useMarkers } from "@/lib/queries";
import { resolveCategory, type MarkerCategoryRead, type MarkerRead } from "@/lib/types";

interface MarkerSummaryProps {
  incidentId: string;
  videoId: string;
  frameCount: number | null;
}

const STRIP_HEIGHT = 16;
const POINT_WIDTH = 2;
const SEGMENT_BAND_TOP = 6;
const SEGMENT_BAND_HEIGHT = 4;
const HIT_TOLERANCE_PX = 6;

export function MarkerSummary({ incidentId, videoId, frameCount }: MarkerSummaryProps) {
  const navigate = useNavigate();
  const { data: markers = [], isLoading } = useMarkers(videoId);
  const { data: categories } = useMarkerCategories();
  const stripRef = useRef<HTMLCanvasElement>(null);

  const summary = useMemo(() => summarize(markers, categories), [markers, categories]);

  useEffect(() => {
    const canvas = stripRef.current;
    if (!canvas) return;
    paintStrip(canvas, markers, frameCount);
    const ro = new ResizeObserver(() => paintStrip(canvas, markers, frameCount));
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [markers, frameCount]);

  const onCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = stripRef.current;
    if (!canvas || !frameCount || frameCount <= 0) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = e.clientX - rect.left;
    const hit = findNearestMarker(markers, x, rect.width, frameCount);
    if (hit) {
      navigateToFrame(navigate, incidentId, videoId, hit.start_frame, hit.id);
    } else {
      const frame = Math.round((x / rect.width) * frameCount);
      navigateToFrame(navigate, incidentId, videoId, frame);
    }
  };

  if (isLoading) {
    return <div className="text-xs text-ink-tertiary">Loading markers…</div>;
  }

  if (markers.length === 0) {
    return <div className="text-xs text-ink-tertiary">No markers</div>;
  }

  return (
    <Tooltip.Provider delayDuration={200}>
      <div className="flex items-center gap-3" data-testid="marker-summary">
        <canvas
          ref={stripRef}
          onClick={onCanvasClick}
          className="block flex-1 min-w-0 rounded border border-border bg-card cursor-pointer hover:border-ink-tertiary"
          style={{ height: STRIP_HEIGHT }}
          aria-label={`${summary.total} markers — click to jump to a frame in review`}
          role="button"
        />

        <div className="shrink-0 text-xs text-ink-secondary leading-tight">
          <div className="font-medium">
            {summary.total} {summary.total === 1 ? "marker" : "markers"}
          </div>
          <div className="text-ink-tertiary">
            {summary.points} pts · {summary.segments} segs
          </div>
        </div>

        <div className="shrink-0 flex items-center gap-1">
          {summary.categories.map(({ category, color, label, count }) => (
            <Tooltip.Root key={category}>
              <Tooltip.Trigger asChild>
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full"
                  style={{ background: color }}
                  aria-label={`${label}: ${count}`}
                />
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  side="top"
                  className="bg-card border border-border rounded px-2 py-1 text-xs text-ink-primary shadow-md"
                >
                  {label}: {count}
                  <Tooltip.Arrow className="fill-border" />
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          ))}
        </div>
      </div>
    </Tooltip.Provider>
  );
}

function navigateToFrame(
  navigate: ReturnType<typeof useNavigate>,
  incidentId: string,
  videoId: string,
  frame: number,
  markerId?: string,
) {
  const params = new URLSearchParams({ seek: String(Math.max(0, Math.floor(frame))) });
  if (markerId) params.set("marker", markerId);
  navigate(`/incidents/${incidentId}/videos/${videoId}?${params.toString()}`);
}

interface CategoryUsage {
  category: string;
  color: string;
  label: string;
  count: number;
}

interface MarkerSummaryStats {
  total: number;
  points: number;
  segments: number;
  categories: CategoryUsage[];
}

export function summarize(
  markers: MarkerRead[],
  categories?: MarkerCategoryRead[],
): MarkerSummaryStats {
  const byCategory = new Map<string, CategoryUsage>();
  let points = 0;
  let segments = 0;
  for (const m of markers) {
    if (m.kind === "point") points += 1;
    else segments += 1;
    const entry = resolveCategory(m.category, categories);
    const existing = byCategory.get(entry.slug);
    if (existing) {
      existing.count += 1;
    } else {
      byCategory.set(entry.slug, {
        category: entry.slug,
        color: m.color || entry.color,
        label: entry.label,
        count: 1,
      });
    }
  }
  return {
    total: markers.length,
    points,
    segments,
    categories: Array.from(byCategory.values()).sort((a, b) => b.count - a.count),
  };
}

/** Find the marker under x; segments take priority (wider hit area), then nearest point ±6 px. */
export function findNearestMarker(
  markers: MarkerRead[],
  x: number,
  widthPx: number,
  frameCount: number,
): MarkerRead | null {
  if (frameCount <= 0 || widthPx <= 0) return null;
  const scale = widthPx / frameCount;

  for (const m of markers) {
    if (m.kind !== "segment" || m.end_frame == null) continue;
    const x0 = m.start_frame * scale;
    const x1 = m.end_frame * scale;
    if (x >= x0 - 1 && x <= x1 + 1) return m;
  }

  let best: MarkerRead | null = null;
  let bestDist = HIT_TOLERANCE_PX + 1;
  for (const m of markers) {
    if (m.kind !== "point") continue;
    const px = m.start_frame * scale;
    const d = Math.abs(px - x);
    if (d < bestDist) {
      best = m;
      bestDist = d;
    }
  }
  return best;
}

function paintStrip(
  canvas: HTMLCanvasElement,
  markers: MarkerRead[],
  frameCount: number | null,
) {
  const cssWidth = canvas.clientWidth;
  if (cssWidth <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(cssWidth * dpr);
  const pixelHeight = Math.round(STRIP_HEIGHT * dpr);

  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, STRIP_HEIGHT);

  if (!frameCount || frameCount <= 0) return;

  const scale = cssWidth / frameCount;

  for (const m of markers) {
    if (m.kind !== "segment" || m.end_frame == null) continue;
    const x0 = m.start_frame * scale;
    const x1 = m.end_frame * scale;
    const w = Math.max(1, x1 - x0);
    ctx.fillStyle = m.color;
    ctx.fillRect(Math.floor(x0), SEGMENT_BAND_TOP, w, SEGMENT_BAND_HEIGHT);
  }

  for (const m of markers) {
    if (m.kind !== "point") continue;
    const x = m.start_frame * scale;
    ctx.fillStyle = m.color;
    ctx.fillRect(Math.floor(x - POINT_WIDTH / 2), 0, POINT_WIDTH, STRIP_HEIGHT);
  }
}
