/**
 * One lane row in the multi-lane sync timeline. Renders the video's thumbnail
 * strip clipped into the lane's pixel range plus markers as colored chips.
 *
 * The lane sits at `member.offset_frames / fps` seconds on the master ruler.
 * Dragging the body translates that. Clicking a marker selects it as the
 * lane's "landmark candidate" for snap.
 */
import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, Pin, RotateCcw } from "lucide-react";

import { useThumbs } from "@/timeline/assets";
import type { MarkerRead, VideoRead } from "@/lib/types";
import { formatOffsetSeconds } from "./syncMath";

const LANE_HEIGHT = 72;
const HEADER_HEIGHT = 24;
const BODY_HEIGHT = LANE_HEIGHT - HEADER_HEIGHT - 4; // 4 px footer gutter

interface Props {
  incidentId: string;
  video: VideoRead;
  markers: MarkerRead[];
  offsetFrames: number;
  pendingOffsetFrames: number | null;
  isReference: boolean;
  isFocused: boolean;
  selectedMarkerId: string | null;
  pxPerSec: number;
  startSecondsOnMaster: number;
  videoSeconds: number;
  onFocus: () => void;
  onMarkerClick: (marker: MarkerRead) => void;
  onPin: () => void;
  onResetOffset: () => void;
  onDragOffsetSeconds: (deltaSeconds: number) => void;
  onCommitOffset: () => void;
}

export function SyncLane({
  incidentId,
  video,
  markers,
  offsetFrames,
  pendingOffsetFrames,
  isReference,
  isFocused,
  selectedMarkerId,
  pxPerSec,
  startSecondsOnMaster,
  videoSeconds,
  onFocus,
  onMarkerClick,
  onPin,
  onResetOffset,
  onDragOffsetSeconds,
  onCommitOffset,
}: Props) {
  const fps = video.fps ?? 30;
  const visibleOffset = pendingOffsetFrames ?? offsetFrames;

  const laneLeftPx = startSecondsOnMaster * pxPerSec;
  const laneWidthPx = Math.max(80, videoSeconds * pxPerSec);

  const dragRef = useRef<{ startX: number } | null>(null);

  const onPointerDown = (e: React.PointerEvent) => {
    if (isReference) return;
    if ((e.target as HTMLElement).closest("[data-no-drag]")) return;
    onFocus();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragRef.current || isReference) return;
    const dx = e.clientX - dragRef.current.startX;
    const deltaSeconds = dx / pxPerSec;
    onDragOffsetSeconds(deltaSeconds);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!dragRef.current) return;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    dragRef.current = null;
    onCommitOffset();
  };

  return (
    <div
      tabIndex={0}
      role="group"
      aria-label={`${video.original_filename} lane, offset ${visibleOffset} frames`}
      onFocus={onFocus}
      onMouseDown={onFocus}
      className={
        "relative outline-none focus-visible:ring-2 focus-visible:ring-accent/60 " +
        "border rounded bg-panel transition-colors " +
        (isFocused ? "border-accent-dim" : "border-border")
      }
      style={{ height: LANE_HEIGHT }}
    >
      {/* Header strip */}
      <div
        className="flex items-center gap-2 px-2 border-b border-border bg-card text-xs"
        style={{ height: HEADER_HEIGHT }}
      >
        <span className="font-medium truncate flex-1" title={video.original_filename}>
          {video.original_filename}
        </span>
        {isReference && (
          <span className="px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wider bg-accent/10 text-accent">
            anchor
          </span>
        )}
        <span className="font-mono text-ink-secondary">
          {visibleOffset}f
        </span>
        <span className="font-mono text-ink-tertiary">
          {formatOffsetSeconds(visibleOffset, fps)}
        </span>
        <button
          data-no-drag
          onClick={onPin}
          title={isReference ? "Anchor lane — other cameras align to this one" : "Pin as anchor"}
          className={
            "p-1 -mx-0.5 rounded " +
            (isReference
              ? "text-accent"
              : "text-ink-tertiary hover:text-ink-primary hover:bg-card")
          }
        >
          <Pin size={12} fill={isReference ? "currentColor" : "none"} />
        </button>
        {!isReference && (
          <button
            data-no-drag
            onClick={onResetOffset}
            title="Reset offset to 0"
            className="p-1 rounded text-ink-tertiary hover:text-ink-primary hover:bg-card"
          >
            <RotateCcw size={12} />
          </button>
        )}
        <Link
          data-no-drag
          to={`/incidents/${incidentId}/videos/${video.id}`}
          title="Open in video review"
          className="p-1 rounded text-ink-tertiary hover:text-ink-primary hover:bg-card"
        >
          <ExternalLink size={12} />
        </Link>
      </div>

      {/* Body */}
      <div
        className={
          "relative overflow-hidden " +
          (isReference ? "cursor-default" : "cursor-grab active:cursor-grabbing")
        }
        style={{ height: BODY_HEIGHT }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {/* The lane "tape" — translated horizontally to land at master t = startSeconds */}
        <div
          className="absolute top-0 bottom-0"
          style={{
            transform: `translateX(${laneLeftPx}px)`,
            width: laneWidthPx,
          }}
        >
          <ThumbStrip
            incidentId={incidentId}
            videoId={video.id}
            fps={fps}
            videoSeconds={videoSeconds}
            widthPx={laneWidthPx}
            heightPx={BODY_HEIGHT}
          />
          {/* Marker overlay */}
          <MarkerOverlay
            markers={markers}
            videoSeconds={videoSeconds}
            widthPx={laneWidthPx}
            heightPx={BODY_HEIGHT}
            selectedMarkerId={selectedMarkerId}
            onMarkerClick={onMarkerClick}
          />
        </div>
        {markers.length === 0 && (
          <div className="absolute right-2 bottom-1 text-[10px] text-ink-tertiary pointer-events-none">
            No markers · open in video review to add one
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thumbnail strip (slices of the existing thumbs_1s.jpg sprite)
// ---------------------------------------------------------------------------

function ThumbStrip({
  incidentId,
  videoId,
  fps,
  videoSeconds,
  widthPx,
  heightPx,
}: {
  incidentId: string;
  videoId: string;
  fps: number;
  videoSeconds: number;
  widthPx: number;
  heightPx: number;
}) {
  const { data: thumbs, isLoading, isError } = useThumbs(incidentId, videoId, "1s", true);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !thumbs || videoSeconds <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const cssWidth = Math.max(1, Math.round(widthPx));
    const cssHeight = Math.max(1, Math.round(heightPx));
    if (canvas.width !== cssWidth * dpr || canvas.height !== cssHeight * dpr) {
      canvas.width = cssWidth * dpr;
      canvas.height = cssHeight * dpr;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0a0a0c";
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const { manifest, image, tileIndexForFrame } = thumbs;
    const tileAspect = manifest.tile_w / Math.max(1, manifest.tile_h);
    const drawW = cssHeight * tileAspect;
    if (drawW <= 0) return;
    const totalTiles = Math.max(1, Math.floor(cssWidth / drawW));
    for (let i = 0; i <= totalTiles; i += 1) {
      const seconds = (i / totalTiles) * videoSeconds;
      const frame = Math.floor(seconds * fps);
      const tileIdx = tileIndexForFrame(frame, fps);
      const sx = (tileIdx % manifest.cols) * manifest.tile_w;
      const sy = Math.floor(tileIdx / manifest.cols) * manifest.tile_h;
      ctx.drawImage(
        image,
        sx,
        sy,
        manifest.tile_w,
        manifest.tile_h,
        i * drawW,
        0,
        drawW,
        cssHeight
      );
    }
  }, [thumbs, videoSeconds, widthPx, heightPx, fps]);

  return (
    <div className="relative" style={{ width: widthPx, height: heightPx }}>
      <canvas
        ref={canvasRef}
        style={{ width: widthPx, height: heightPx }}
        className="block bg-page"
      />
      {(!thumbs || videoSeconds <= 0) && (
        <div className="absolute inset-0 flex items-center justify-center text-[10px] text-ink-tertiary pointer-events-none">
          {isError
            ? "thumbnails unavailable"
            : isLoading || !thumbs
              ? "loading thumbnails…"
              : "no duration probed yet"}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Marker overlay
// ---------------------------------------------------------------------------

function MarkerOverlay({
  markers,
  videoSeconds,
  widthPx,
  heightPx,
  selectedMarkerId,
  onMarkerClick,
}: {
  markers: MarkerRead[];
  videoSeconds: number;
  widthPx: number;
  heightPx: number;
  selectedMarkerId: string | null;
  onMarkerClick: (m: MarkerRead) => void;
}) {
  if (videoSeconds <= 0) return null;
  const scale = widthPx / videoSeconds;
  const segmentBandTop = Math.round(heightPx * 0.5) - 2;
  return (
    <>
      {markers.map((m) => {
        const x = m.start_seconds * scale;
        const isSelected = selectedMarkerId === m.id;
        if (m.kind === "segment" && m.end_seconds != null) {
          const w = Math.max(2, (m.end_seconds - m.start_seconds) * scale);
          return (
            <button
              data-no-drag
              key={m.id}
              onClick={(e) => {
                e.stopPropagation();
                onMarkerClick(m);
              }}
              title={m.label || "(unlabeled segment)"}
              aria-label={`Segment marker: ${m.label || "unlabeled"}`}
              className={
                "absolute outline-none focus-visible:ring-2 focus-visible:ring-accent/60 " +
                (isSelected ? "ring-1 ring-accent" : "")
              }
              style={{
                left: x,
                top: segmentBandTop,
                width: w,
                height: 4,
                background: m.color,
              }}
            />
          );
        }
        return (
          <button
            data-no-drag
            key={m.id}
            onClick={(e) => {
              e.stopPropagation();
              onMarkerClick(m);
            }}
            title={m.label || "(unlabeled point)"}
            aria-label={`Point marker: ${m.label || "unlabeled"}`}
            className={
              "absolute outline-none focus-visible:ring-2 focus-visible:ring-accent/60 " +
              (isSelected ? "ring-1 ring-accent" : "")
            }
            style={{
              left: x - 1,
              top: 0,
              width: 2,
              height: heightPx,
              background: m.color,
            }}
          >
            <span
              className="absolute -top-0.5 -left-1 w-2.5 h-2.5"
              style={{
                background: m.color,
                clipPath:
                  "polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)",
              }}
            />
          </button>
        );
      })}
    </>
  );
}
