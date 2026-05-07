/**
 * Single-frame thumbnail rendered from the existing ``thumbs_1s`` sprite.
 *
 * Reusing the ingest sprite means the comparison drawer needs no new
 * derived asset and no extra HTTP cost — the sprite is already cached by
 * nginx for the timeline strip. We crop the right tile to a small
 * ``<canvas>`` so the comparison drawer's two-up layout stays crisp.
 *
 * The sprite + manifest are loaded once per video (TanStack Query cache),
 * so opening many comparison drawers across the same video is free after
 * the first.
 */
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";

interface ThumbsManifest {
  tile_w: number;
  tile_h: number;
  cols: number;
  rows: number;
  count: number;
  interval: string;
  /** Actual sampling stride in seconds; absent on legacy manifests (fall back to 1.0). */
  interval_seconds?: number | null;
}

interface ThumbnailProps {
  incidentId: string;
  videoId: string;
  /** Source-time in seconds. Snaps to the nearest 1s tile. */
  seconds: number;
  /** Optional CSS px width (height derives from sprite aspect ratio). */
  widthPx?: number;
  className?: string;
}

const SPRITE_LOAD_TIMEOUT_MS = 10_000;

/** Loads + decodes the thumbs_1s sprite once per video, cached. */
function useThumbSprite(incidentId: string, videoId: string) {
  return useQuery({
    queryKey: ["video", videoId, "thumb-sprite-1s"],
    enabled: Boolean(videoId && incidentId),
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<{
      manifest: ThumbsManifest;
      bitmap: ImageBitmap | null;
    }> => {
      const spriteUrl = `/data/incidents/${incidentId}/derived/${videoId}/thumbs_1s.jpg`;
      const manifestUrl = `/data/incidents/${incidentId}/derived/${videoId}/thumbs_1s.json`;

      const manifestRes = await fetch(manifestUrl);
      if (!manifestRes.ok) {
        throw new Error(`thumbs_1s manifest ${manifestRes.status}`);
      }
      const manifest = (await manifestRes.json()) as ThumbsManifest;

      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), SPRITE_LOAD_TIMEOUT_MS);
      try {
        const spriteRes = await fetch(spriteUrl, { signal: ac.signal });
        if (!spriteRes.ok) {
          throw new Error(`sprite ${spriteRes.status}`);
        }
        const blob = await spriteRes.blob();
        const bitmap = blob.size > 0 ? await createImageBitmap(blob) : null;
        return { manifest, bitmap };
      } finally {
        clearTimeout(timer);
      }
    },
  });
}

export function Thumbnail({
  incidentId,
  videoId,
  seconds,
  widthPx = 160,
  className,
}: ThumbnailProps) {
  const { data, isLoading, isError } = useThumbSprite(incidentId, videoId);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!data?.manifest || !data.bitmap) return;
    const { manifest, bitmap } = data;
    // Use the manifest's actual sampling stride; fall back to 1.0 s for
    // legacy sprites that predate the interval_seconds field.
    const strideSeconds = manifest.interval_seconds ?? 1.0;
    const tileIdx = Math.max(
      0,
      Math.min(manifest.count - 1, Math.floor(seconds / strideSeconds))
    );
    const col = tileIdx % manifest.cols;
    const row = Math.floor(tileIdx / manifest.cols);
    const sx = col * manifest.tile_w;
    const sy = row * manifest.tile_h;

    const aspect = manifest.tile_h / manifest.tile_w;
    const cssW = widthPx;
    const cssH = Math.round(cssW * aspect);
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
      canvas.width = cssW * dpr;
      canvas.height = cssH * dpr;
    }
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.drawImage(
      bitmap,
      sx,
      sy,
      manifest.tile_w,
      manifest.tile_h,
      0,
      0,
      cssW,
      cssH,
    );
  }, [data, seconds, widthPx]);

  const fallbackHeight = Math.round((widthPx * 9) / 16);
  if (isLoading) {
    return (
      <div className={className} style={{ width: widthPx, height: fallbackHeight }}>
        <div className="w-full h-full rounded bg-card animate-pulse" />
      </div>
    );
  }
  if (isError || !data?.bitmap) {
    return (
      <div className={className} style={{ width: widthPx, height: fallbackHeight }}>
        <div className="w-full h-full rounded bg-card border border-border text-xs text-ink-tertiary flex items-center justify-center">
          no thumb
        </div>
      </div>
    );
  }
  return (
    <canvas
      ref={canvasRef}
      className={className}
      role="img"
      aria-label={`Thumbnail at ${formatTimestamp(seconds)}`}
    />
  );
}

function formatTimestamp(seconds: number): string {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0)
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}
