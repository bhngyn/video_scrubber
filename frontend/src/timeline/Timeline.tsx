/**
 * Hand-rolled 2D-canvas timeline. Two layers:
 *
 *   ``<canvas data-layer="static">``   ruler + thumbs + waveform — repaints
 *                                      only on viewport / asset / size change.
 *   ``<canvas data-layer="overlay">``  playhead + hover line — repaints every
 *                                      animation frame from the Zustand store
 *                                      directly, so React never re-renders to
 *                                      move the playhead.
 *
 * Sizes are tracked via ResizeObserver. devicePixelRatio is handled by setting
 * canvas pixel-buffer size = CSS size × DPR and pre-scaling the context.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMotion, useThumbs, useWaveform, type MotionData } from "./assets";
import {
  frameToPx,
  pxToFrame,
  useViewport,
  usePlayhead,
} from "@/store/playhead";
import { useMarkerSelection } from "@/store/markers";
import type { MarkerRead } from "@/lib/types";

export interface TimelineProps {
  incidentId: string;
  videoId: string;
  fps: number;
  frameCount: number | null;
  duration: number | null;
  markers: MarkerRead[];
}

const LANE_RULER_H = 24;
const LANE_THUMBS_H = 60;
const LANE_WAVE_H = 48;
const LANE_MOTION_H = 24;
const LANE_MARKERS_H = 32;
const TOTAL_H = LANE_RULER_H + LANE_THUMBS_H + LANE_WAVE_H + LANE_MOTION_H + LANE_MARKERS_H;

/** Multi-resolution tier picker. Anchored to ``framesPerPixel``: */
function pickThumbsTier(fpp: number, _fps: number): "1s" | "5f" {
  // 1s thumb spans `fps` frames. We want at most one thumb per pixel-wide tile.
  // If fpp < 5 (i.e. zoomed in a lot), prefer 5f so we don't repeat tiles.
  if (fpp < 5) return "5f";
  return "1s";
}
function pickWaveformTier(fpp: number, fps: number): "1s" | "100ms" | "10ms" {
  // 1s @ fps frames. 100ms @ fps/10. 10ms @ fps/100.
  if (fpp <= fps / 10) return "10ms";  // very zoomed in
  if (fpp <= fps) return "100ms";       // medium zoom
  return "1s";                            // wide
}

export function Timeline(props: TimelineProps) {
  const { incidentId, videoId, fps, frameCount, duration, markers } = props;

  const rootRef = useRef<HTMLDivElement>(null);
  const staticCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);

  const sizeRef = useRef({ width: 0, dpr: 1 });

  // Active resolution tiers. React state so render swaps when zoom crosses
  // a threshold; we always preload the adjacent finer tier in the background.
  const [thumbsTier, setThumbsTier] = useState<"1s" | "5f">("1s");
  const [waveformTier, setWaveformTier] = useState<"1s" | "100ms" | "10ms">("1s");

  const thumbs = useThumbs(incidentId, videoId, thumbsTier, true);
  const thumbs5f = useThumbs(incidentId, videoId, "5f", thumbsTier === "1s"); // preload finer
  const waveform = useWaveform(incidentId, videoId, waveformTier, true);
  const wave100 = useWaveform(incidentId, videoId, "100ms", waveformTier === "1s");
  const wave10 = useWaveform(incidentId, videoId, "10ms", waveformTier === "100ms");
  const motion = useMotion(incidentId, videoId, true);

  // Subscribe to viewport and pick tiers when the zoom changes.
  useEffect(() => {
    const choose = () => {
      const vp = useViewport.getState();
      setThumbsTier(pickThumbsTier(vp.framesPerPixel, fps));
      setWaveformTier(pickWaveformTier(vp.framesPerPixel, fps));
    };
    choose();
    const unsub = useViewport.subscribe(choose);
    return () => unsub();
  }, [fps]);

  // Touch the preloaders so TS doesn't drop them; their queries fire as side-effects.
  void thumbs5f;
  void wave100;
  void wave10;

  // Initial fit-to-viewport once we know the frame count and width.
  useEffect(() => {
    if (!frameCount) return;
    const w = sizeRef.current.width;
    if (w > 0) useViewport.getState().fit(w, frameCount);
  }, [frameCount]);

  // ---- Resize handling ----
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const ro = new ResizeObserver(() => {
      const rect = root.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      sizeRef.current = { width: Math.floor(rect.width), dpr };
      const setCanvas = (c: HTMLCanvasElement | null) => {
        if (!c) return;
        c.width = Math.floor(rect.width * dpr);
        c.height = Math.floor(TOTAL_H * dpr);
        c.style.width = `${Math.floor(rect.width)}px`;
        c.style.height = `${TOTAL_H}px`;
      };
      setCanvas(staticCanvasRef.current);
      setCanvas(overlayCanvasRef.current);
      // Re-fit on resize if we have a frame count.
      if (frameCount) useViewport.getState().fit(sizeRef.current.width, frameCount);
      drawStatic();
    });
    ro.observe(root);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameCount]);

  // ---- Static layer: ruler + thumbs + waveform ----
  function drawStatic() {
    const c = staticCanvasRef.current;
    const w = sizeRef.current.width;
    const dpr = sizeRef.current.dpr;
    if (!c || w === 0) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, TOTAL_H);

    const vp = useViewport.getState();

    // Background.
    ctx.fillStyle = "#0f0f12";
    ctx.fillRect(0, 0, w, TOTAL_H);

    // ---- Ruler ----
    const rulerY = 0;
    ctx.fillStyle = "#141417";
    ctx.fillRect(0, rulerY, w, LANE_RULER_H);
    drawRuler(ctx, w, rulerY, vp.startFrame, vp.framesPerPixel, fps);

    // ---- Thumbs ----
    const thumbsY = LANE_RULER_H;
    ctx.fillStyle = "#0a0a0c";
    ctx.fillRect(0, thumbsY, w, LANE_THUMBS_H);
    if (thumbs.data) {
      drawThumbs(
        ctx,
        w,
        thumbsY,
        LANE_THUMBS_H,
        vp.startFrame,
        vp.framesPerPixel,
        fps,
        thumbs.data
      );
    }

    // ---- Waveform ----
    const waveY = LANE_RULER_H + LANE_THUMBS_H;
    ctx.fillStyle = "#0a0a0c";
    ctx.fillRect(0, waveY, w, LANE_WAVE_H);
    if (waveform.data) {
      drawWaveform(
        ctx,
        w,
        waveY,
        LANE_WAVE_H,
        vp.startFrame,
        vp.framesPerPixel,
        fps,
        waveform.data
      );
    }

    // ---- Motion ----
    const motionY = LANE_RULER_H + LANE_THUMBS_H + LANE_WAVE_H;
    ctx.fillStyle = "#0a0a0c";
    ctx.fillRect(0, motionY, w, LANE_MOTION_H);
    if (motion.data) {
      drawMotion(
        ctx,
        w,
        motionY,
        LANE_MOTION_H,
        vp.startFrame,
        vp.framesPerPixel,
        fps,
        motion.data
      );
    }

    // ---- Markers ----
    const markersY = LANE_RULER_H + LANE_THUMBS_H + LANE_WAVE_H + LANE_MOTION_H;
    ctx.fillStyle = "#101013";
    ctx.fillRect(0, markersY, w, LANE_MARKERS_H);
    drawMarkers(
      ctx,
      w,
      markersY,
      LANE_MARKERS_H,
      vp.startFrame,
      vp.framesPerPixel,
      markers,
      useMarkerSelection.getState().selectedId
    );

    // Lane separators.
    ctx.strokeStyle = "#1c1c21";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, LANE_RULER_H + 0.5);
    ctx.lineTo(w, LANE_RULER_H + 0.5);
    ctx.moveTo(0, LANE_RULER_H + LANE_THUMBS_H + 0.5);
    ctx.lineTo(w, LANE_RULER_H + LANE_THUMBS_H + 0.5);
    ctx.moveTo(0, motionY + 0.5);
    ctx.lineTo(w, motionY + 0.5);
    ctx.moveTo(0, markersY + 0.5);
    ctx.lineTo(w, markersY + 0.5);
    ctx.stroke();
  }

  // Repaint static layer when viewport/data/markers/size changes.
  useEffect(() => {
    drawStatic();
    const unsubViewport = useViewport.subscribe(() => drawStatic());
    const unsubSelection = useMarkerSelection.subscribe(() => drawStatic());
    return () => {
      unsubViewport();
      unsubSelection();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thumbs.data, waveform.data, motion.data, fps, frameCount, markers]);

  // ---- Overlay layer: playhead, ticking at 60Hz ----
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const c = overlayCanvasRef.current;
      const w = sizeRef.current.width;
      const dpr = sizeRef.current.dpr;
      if (c && w) {
        const ctx = c.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, w, TOTAL_H);
          const vp = useViewport.getState();
          const ph = usePlayhead.getState();
          const x = frameToPx(ph.frame, vp);
          if (x >= -1 && x <= w + 1) {
            ctx.strokeStyle = "#4cc9f0";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(Math.round(x) + 0.5, 0);
            ctx.lineTo(Math.round(x) + 0.5, TOTAL_H);
            ctx.stroke();
            // Top handle bulb.
            ctx.fillStyle = "#4cc9f0";
            ctx.beginPath();
            ctx.arc(x, 4, 3, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  // ---- Mouse handlers: scrub on click + drag, scroll-wheel zoom ----
  function localX(ev: React.MouseEvent | MouseEvent): number {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return 0;
    return Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
  }

  function onMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const x = localX(e);
    const y = e.nativeEvent.offsetY;
    const markersY = LANE_RULER_H + LANE_THUMBS_H + LANE_WAVE_H;

    // Hit-test the markers lane first.
    if (y >= markersY && y <= markersY + LANE_MARKERS_H) {
      const vp = useViewport.getState();
      const hit = pickMarkerAt(x, markers, vp);
      if (hit) {
        useMarkerSelection.getState().setSelected(hit.id);
        usePlayhead.getState().setFrame(hit.start_frame);
        return;
      }
      // Empty area in the markers lane: also deselect.
      useMarkerSelection.getState().setSelected(null);
    }

    // Otherwise scrub the playhead.
    const setScrubbing = usePlayhead.getState().setScrubbing;
    setScrubbing(true);
    seekToPx(x);
    const move = (mv: MouseEvent) => seekToPx(localX(mv));
    const up = () => {
      setScrubbing(false);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  function seekToPx(px: number) {
    const vp = useViewport.getState();
    const f = pxToFrame(px, vp);
    usePlayhead.getState().setFrame(f);
  }

  function onWheel(e: React.WheelEvent) {
    if (!frameCount) return;
    e.preventDefault();
    const vp = useViewport.getState();
    const w = sizeRef.current.width;
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      // Zoom toward cursor frame.
      const anchorPx = localX(e.nativeEvent);
      const anchorFrame = pxToFrame(anchorPx, vp);
      const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
      useViewport
        .getState()
        .zoomToward(anchorFrame, factor, w, frameCount);
    } else {
      // Horizontal pan.
      const deltaFrames = e.deltaX * vp.framesPerPixel;
      useViewport.getState().setViewport({
        startFrame: Math.max(0, Math.floor(vp.startFrame + deltaFrames)),
      });
    }
  }

  return (
    <div className="relative bg-page select-none">
      <div
        ref={rootRef}
        className="relative cursor-crosshair"
        style={{ height: TOTAL_H }}
        onMouseDown={onMouseDown}
        onWheel={onWheel}
      >
        <canvas
          ref={staticCanvasRef}
          data-layer="static"
          className="absolute inset-0"
        />
        <canvas
          ref={overlayCanvasRef}
          data-layer="overlay"
          className="absolute inset-0 pointer-events-none"
        />
      </div>

      {/* Status strip below */}
      <div className="h-6 bg-panel border-t border-border px-3 flex items-center gap-3 text-xs text-ink-tertiary">
        <span>{duration ? formatDuration(duration) : "—"}</span>
        <span>·</span>
        <span>{frameCount ?? "—"} frames</span>
        <span>·</span>
        <span>{fps} fps</span>
        <span className="ml-auto">
          Press M for marker · J/K/L transport · ?
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Drawers
// ---------------------------------------------------------------------------

function drawRuler(
  ctx: CanvasRenderingContext2D,
  width: number,
  y: number,
  startFrame: number,
  fpp: number,
  fps: number
) {
  if (fps <= 0 || fpp <= 0) return;
  // Pick a major tick interval that lands on a "nice" number of seconds for
  // the current zoom level. Aim for one major tick per ~140px.
  const targetMajorPx = 140;
  const targetMajorSeconds = (targetMajorPx * fpp) / fps;
  const majorSec = pickNiceInterval(targetMajorSeconds);

  ctx.fillStyle = "#9b9ba6";
  ctx.font = "11px JetBrains Mono, ui-monospace, monospace";
  ctx.textBaseline = "alphabetic";
  ctx.strokeStyle = "#2a2a31";
  ctx.lineWidth = 1;

  const startSec = startFrame / fps;
  const endSec = (startFrame + width * fpp) / fps;
  const firstTick = Math.floor(startSec / majorSec) * majorSec;

  for (let t = firstTick; t <= endSec + majorSec; t += majorSec) {
    const f = t * fps;
    const x = (f - startFrame) / fpp;
    if (x < -50 || x > width + 50) continue;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, y);
    ctx.lineTo(Math.round(x) + 0.5, y + 24);
    ctx.stroke();
    ctx.fillText(formatTickLabel(t, majorSec), Math.round(x) + 4, y + 16);
  }

  // Minor ticks: 5 per major.
  const minorSec = majorSec / 5;
  const firstMinor = Math.floor(startSec / minorSec) * minorSec;
  ctx.strokeStyle = "#1c1c21";
  for (let t = firstMinor; t <= endSec + minorSec; t += minorSec) {
    const f = t * fps;
    const x = (f - startFrame) / fpp;
    if (x < -10 || x > width + 10) continue;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, y + 18);
    ctx.lineTo(Math.round(x) + 0.5, y + 24);
    ctx.stroke();
  }
}

function pickNiceInterval(seconds: number): number {
  if (seconds <= 0) return 1;
  const candidates = [
    1 / 60, 1 / 30, 1 / 10, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600,
  ];
  for (const c of candidates) if (c >= seconds) return c;
  return candidates[candidates.length - 1];
}

function formatTickLabel(seconds: number, intervalSec: number): string {
  if (intervalSec < 1) {
    return `${seconds.toFixed(intervalSec < 0.1 ? 2 : 1)}s`;
  }
  const total = Math.round(seconds);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pp = (n: number) => String(n).padStart(2, "0");
  if (h > 0) return `${pp(h)}:${pp(m)}:${pp(s)}`;
  return `${pp(m)}:${pp(s)}`;
}

function drawThumbs(
  ctx: CanvasRenderingContext2D,
  width: number,
  y: number,
  height: number,
  startFrame: number,
  fpp: number,
  fps: number,
  thumbs: ReturnType<typeof useThumbs> extends { data: infer R } ? Exclude<R, undefined> : never
) {
  // Pixel-aligned tile draw. We aim to render one strip-tile per tile_w pixels.
  const tileW = thumbs.manifest.tile_w;
  const tileH = thumbs.manifest.tile_h;
  const drawW = tileW; // 1:1 from sprite
  const drawH = height;

  for (let x = 0; x < width; x += drawW) {
    const frameAtX = startFrame + x * fpp;
    const idx = thumbs.tileIndexForFrame(frameAtX, fps);
    const col = idx % thumbs.manifest.cols;
    const row = Math.floor(idx / thumbs.manifest.cols);
    ctx.drawImage(
      thumbs.image,
      col * tileW,
      row * tileH,
      tileW,
      tileH,
      x,
      y,
      drawW,
      drawH
    );
  }
}

function drawWaveform(
  ctx: CanvasRenderingContext2D,
  width: number,
  y: number,
  height: number,
  startFrame: number,
  fpp: number,
  fps: number,
  wf: import("@/util/waveform").WaveformData
) {
  ctx.strokeStyle = "#4cc9f0";
  ctx.fillStyle = "rgba(76, 201, 240, 0.35)";
  ctx.lineWidth = 1;

  const midY = y + height / 2;
  const ampPx = (height - 4) / 2;
  // For each pixel column, find the bucket that maps to it (or aggregate
  // multiple buckets if zoomed out) and draw a vertical line min..max.
  const samplesPerSecond = wf.sampleRate;
  const bucketSecs = wf.bucketSamples / samplesPerSecond;
  const bucketsPerPx = (fpp / fps) / bucketSecs;

  ctx.beginPath();
  for (let x = 0; x < width; x++) {
    const frameAtX = startFrame + x * fpp;
    const tAtX = frameAtX / fps;
    const startBucket = Math.max(0, Math.floor(tAtX / bucketSecs));
    const endBucket = Math.max(startBucket + 1, Math.ceil((tAtX + (fpp / fps)) / bucketSecs));
    if (startBucket >= wf.numBuckets) break;
    let lo = 0;
    let hi = 0;
    const upper = Math.min(endBucket, wf.numBuckets);
    for (let b = startBucket; b < upper; b++) {
      const min = wf.peaks[b * 2];
      const max = wf.peaks[b * 2 + 1];
      if (min < lo) lo = min;
      if (max > hi) hi = max;
    }
    const yLo = midY - (lo / 32768) * ampPx;
    const yHi = midY - (hi / 32768) * ampPx;
    ctx.moveTo(x + 0.5, yHi);
    ctx.lineTo(x + 0.5, yLo);
    void bucketsPerPx;
  }
  ctx.stroke();

  // Centerline.
  ctx.strokeStyle = "#2a2a31";
  ctx.beginPath();
  ctx.moveTo(0, Math.round(midY) + 0.5);
  ctx.lineTo(width, Math.round(midY) + 0.5);
  ctx.stroke();
}

function drawMotion(
  ctx: CanvasRenderingContext2D,
  width: number,
  y: number,
  height: number,
  startFrame: number,
  fpp: number,
  fps: number,
  motion: MotionData
) {
  const intervalSec = motion.interval_s || 1.0;
  const intervalFrames = intervalSec * fps;
  // Each pixel column covers `fpp` frames = `fpp / fps` seconds. Find the
  // motion sample(s) that fall inside the column and pick max.
  ctx.strokeStyle = "#9b9ba6";
  ctx.lineWidth = 1;
  for (let x = 0; x < width; x++) {
    const frameAtX = startFrame + x * fpp;
    const tStart = frameAtX / fps;
    const tEnd = tStart + fpp / fps;
    const i0 = Math.max(0, Math.floor(tStart / intervalSec));
    const i1 = Math.min(motion.samples.length, Math.ceil(tEnd / intervalSec));
    let peak = 0;
    for (let i = i0; i < i1; i++) {
      const v = motion.samples[i];
      if (v > peak) peak = v;
    }
    if (peak === 0) continue;
    // Motion scores are typically 0..0.6 for sharp cuts; clamp visually.
    const h = Math.min(height - 2, Math.max(1, Math.round(peak * 6 * (height - 2))));
    const top = y + (height - h);
    ctx.strokeStyle = peak > 0.3 ? "#ffb224" : "#5e5e6b";
    ctx.beginPath();
    ctx.moveTo(x + 0.5, y + height);
    ctx.lineTo(x + 0.5, top);
    ctx.stroke();
    // Frame width that maps to this column — leave x++.
    void intervalFrames;
  }
}

function drawMarkers(
  ctx: CanvasRenderingContext2D,
  width: number,
  y: number,
  height: number,
  startFrame: number,
  fpp: number,
  markers: MarkerRead[],
  selectedId: string | null
) {
  const segHalf = (height - 12) / 2;
  const segCenterY = y + height / 2;
  for (const m of markers) {
    const startPx = (m.start_frame - startFrame) / fpp;
    if (m.kind === "segment" && m.end_frame != null) {
      const endPx = (m.end_frame - startFrame) / fpp;
      if (endPx < -2 || startPx > width + 2) continue;
      const x0 = Math.max(-2, startPx);
      const x1 = Math.min(width + 2, endPx);
      ctx.fillStyle = withAlpha(m.color, m.id === selectedId ? 0.55 : 0.32);
      ctx.fillRect(x0, segCenterY - segHalf, Math.max(2, x1 - x0), segHalf * 2);
      ctx.strokeStyle = m.color;
      ctx.lineWidth = m.id === selectedId ? 2 : 1;
      ctx.strokeRect(x0 + 0.5, segCenterY - segHalf + 0.5, Math.max(2, x1 - x0) - 1, segHalf * 2 - 1);
    } else {
      if (startPx < -8 || startPx > width + 8) continue;
      // Pin shape: triangle on top of vertical line.
      ctx.fillStyle = m.color;
      ctx.beginPath();
      ctx.moveTo(startPx, y + 4);
      ctx.lineTo(startPx - 5, y + 12);
      ctx.lineTo(startPx + 5, y + 12);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = m.id === selectedId ? "#fff" : m.color;
      ctx.lineWidth = m.id === selectedId ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(startPx) + 0.5, y + 12);
      ctx.lineTo(Math.round(startPx) + 0.5, y + height - 2);
      ctx.stroke();
    }
  }
}

function pickMarkerAt(
  x: number,
  markers: MarkerRead[],
  vp: import("@/store/playhead").ViewportState
): MarkerRead | null {
  // Walk segments first (larger hit area), then points (within ±6 px of stem).
  const HIT_PX = 6;
  for (const m of markers) {
    if (m.kind !== "segment" || m.end_frame == null) continue;
    const x0 = (m.start_frame - vp.startFrame) / vp.framesPerPixel;
    const x1 = (m.end_frame - vp.startFrame) / vp.framesPerPixel;
    if (x >= x0 - 1 && x <= x1 + 1) return m;
  }
  for (const m of markers) {
    if (m.kind !== "point") continue;
    const x0 = (m.start_frame - vp.startFrame) / vp.framesPerPixel;
    if (Math.abs(x - x0) <= HIT_PX) return m;
  }
  return null;
}

function withAlpha(hex: string, a: number): string {
  // Accepts #rrggbb. Returns rgba().
  const r = parseInt(hex.slice(1, 3), 16) || 0;
  const g = parseInt(hex.slice(3, 5), 16) || 0;
  const b = parseInt(hex.slice(5, 7), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}
