/**
 * One frame in a multi-camera comparison row.
 *
 * Default state: a static thumbnail drawn from the existing thumbs sprite
 * (cheap, no playback, no decode latency). Clicking swaps the tile for a live
 * `<video>` element seeking to the source frame so you can actually play that
 * moment. Click again to revert to the thumbnail.
 *
 * Used by both the sync-timeline preview strip and the assembly-editor
 * preview strip — they share this primitive so a tile feels the same on both
 * surfaces.
 */
import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";

import { useThumbs } from "@/timeline/assets";
import { proxyUrl } from "@/timeline/assets";

interface Props {
  incidentId: string;
  videoId: string;
  sourceFrame: number;
  sourceFps: number;
  /** Filename / label shown under the tile. */
  label: string;
  /** Optional accent color for the title strip (e.g. lane / clip color). */
  accentColor?: string;
  /** Pixel width of the tile. Height is derived from 16:9. */
  width?: number;
}

export function PreviewTile({
  incidentId,
  videoId,
  sourceFrame,
  sourceFps,
  label,
  accentColor,
  width = 180,
}: Props) {
  const height = Math.round((width * 9) / 16);
  const [live, setLive] = useState(false);
  const sourceSeconds = sourceFrame / Math.max(1, sourceFps);

  return (
    <div
      className="rounded border border-border bg-card overflow-hidden flex flex-col"
      style={{ width }}
    >
      <div
        className="relative bg-black cursor-pointer group"
        style={{ width, height }}
        onClick={() => setLive((v) => !v)}
        title={live ? "Click to show thumbnail" : "Click to play live"}
      >
        {live ? (
          <LiveVideo
            incidentId={incidentId}
            videoId={videoId}
            sourceSeconds={sourceSeconds}
            width={width}
            height={height}
          />
        ) : (
          <ThumbnailFrame
            incidentId={incidentId}
            videoId={videoId}
            sourceFrame={sourceFrame}
            sourceFps={sourceFps}
            width={width}
            height={height}
          />
        )}
        <div className="absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-page/80 to-transparent pointer-events-none" />
        <div className="absolute right-1.5 bottom-1 h-5 w-5 rounded-full bg-page/85 border border-border flex items-center justify-center text-ink-primary opacity-90 group-hover:opacity-100">
          {live ? <Pause size={10} /> : <Play size={10} />}
        </div>
      </div>
      <div
        className="px-2 py-1 border-t border-border flex items-center gap-1.5"
        style={accentColor ? { boxShadow: `inset 3px 0 0 ${accentColor}` } : undefined}
      >
        <span className="text-[11px] font-medium text-ink-primary truncate flex-1" title={label}>
          {label}
        </span>
        <span className="font-mono text-[10px] text-ink-tertiary">
          f{sourceFrame} · {fmtSec(sourceSeconds)}
        </span>
      </div>
    </div>
  );
}

function ThumbnailFrame({
  incidentId,
  videoId,
  sourceFrame,
  sourceFps,
  width,
  height,
}: {
  incidentId: string;
  videoId: string;
  sourceFrame: number;
  sourceFps: number;
  width: number;
  height: number;
}) {
  // Try the fine tier (5-frame intervals) first; fall back to the coarse 1s
  // tier if it's missing. Both tiers may be present at different times during
  // ingest.
  const fine = useThumbs(incidentId, videoId, "5f", true);
  const coarse = useThumbs(incidentId, videoId, "1s", true);
  const thumbs = fine.data ?? coarse.data;
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !thumbs) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, width, height);

    const { manifest, image, tileIndexForFrame } = thumbs;
    const idx = tileIndexForFrame(sourceFrame, sourceFps);
    const sx = (idx % manifest.cols) * manifest.tile_w;
    const sy = Math.floor(idx / manifest.cols) * manifest.tile_h;
    // letterbox the source tile into the 16:9 destination
    const tileAspect = manifest.tile_w / Math.max(1, manifest.tile_h);
    const dstAspect = width / height;
    let dw = width;
    let dh = height;
    let dx = 0;
    let dy = 0;
    if (tileAspect > dstAspect) {
      dh = Math.round(width / tileAspect);
      dy = Math.round((height - dh) / 2);
    } else {
      dw = Math.round(height * tileAspect);
      dx = Math.round((width - dw) / 2);
    }
    ctx.drawImage(
      image,
      sx,
      sy,
      manifest.tile_w,
      manifest.tile_h,
      dx,
      dy,
      dw,
      dh
    );
  }, [thumbs, sourceFrame, sourceFps, width, height]);

  if (!thumbs) {
    return (
      <div
        className="flex items-center justify-center bg-page text-[10px] text-ink-tertiary"
        style={{ width, height }}
      >
        {fine.isError && coarse.isError ? "no thumbnails" : "loading…"}
      </div>
    );
  }

  return <canvas ref={canvasRef} style={{ width, height }} className="block" />;
}

function LiveVideo({
  incidentId,
  videoId,
  sourceSeconds,
  width,
  height,
}: {
  incidentId: string;
  videoId: string;
  sourceSeconds: number;
  width: number;
  height: number;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    const seek = () => {
      try {
        v.currentTime = sourceSeconds;
        void v.play().catch(() => {});
      } catch {
        // not yet loaded
      }
    };
    if (Number.isFinite(v.duration) && v.duration > 0) seek();
    else {
      const h = () => {
        seek();
        v.removeEventListener("loadedmetadata", h);
      };
      v.addEventListener("loadedmetadata", h);
      return () => v.removeEventListener("loadedmetadata", h);
    }
  }, [videoId, sourceSeconds]);
  return (
    <video
      ref={ref}
      src={proxyUrl(incidentId, videoId)}
      muted
      playsInline
      controls={false}
      preload="metadata"
      style={{ width, height }}
      className="bg-black object-contain"
    />
  );
}

function fmtSec(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.floor((s - Math.floor(s)) * 100);
  return `${m}:${String(sec).padStart(2, "0")}.${String(ms).padStart(2, "0")}`;
}
