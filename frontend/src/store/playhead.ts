/**
 * Playhead + timeline-viewport state.
 *
 * The playhead is the most-frequently-changing state in the app — it moves at
 * up to 60 Hz when video plays. Putting it in React state would force re-render
 * on every tick. Putting it in TanStack Query is even worse.
 *
 * Two-layer design (per CLAUDE.md):
 * 1. **Zustand subscribe-only store** — components that need to know on each
 *    frame use ``store.subscribe(...)`` and read from a ref-like pattern.
 * 2. **React state hooks** for things that change at human speeds (zoom,
 *    selected marker, hover) — those re-render fine.
 *
 * Frame is canonical; ``frame`` always wins over derived ``seconds``.
 */
import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import { clampFrame, frameToTime } from "@/util/frames";

export interface PlayheadState {
  /** Current playhead frame, canonical. */
  frame: number;
  /** Seconds derived from frame on assignment. */
  seconds: number;
  /** Source FPS — bound when the video metadata loads. */
  fps: number;
  /** Total frames; null until probe completes. */
  frameCount: number | null;

  /** True while the user is dragging the playhead (suppresses auto-follow during play). */
  scrubbing: boolean;
  /** True while the <video> element is playing. */
  playing: boolean;

  // ---- mutators ----
  setVideoMetadata: (m: { fps: number; frameCount: number | null }) => void;
  /** Set playhead by absolute frame; clamps to [0, frameCount-1] if known. */
  setFrame: (frame: number) => void;
  /** Step ±N frames. */
  stepFrames: (delta: number) => void;
  /** Set playhead by absolute time (seconds). Frame is recomputed. */
  setSeconds: (seconds: number) => void;
  setScrubbing: (b: boolean) => void;
  setPlaying: (b: boolean) => void;
}

export const usePlayhead = create<PlayheadState>()(
  subscribeWithSelector((set, get) => ({
    frame: 0,
    seconds: 0,
    fps: 30,
    frameCount: null,
    scrubbing: false,
    playing: false,

    setVideoMetadata: ({ fps, frameCount }) => {
      set({
        fps: fps > 0 ? fps : 30,
        frameCount,
        frame: 0,
        seconds: 0,
      });
    },

    setFrame: (rawFrame) => {
      const { fps, frameCount } = get();
      const frame = clampFrame(rawFrame, frameCount);
      set({ frame, seconds: frameToTime(frame, fps) });
    },

    stepFrames: (delta) => {
      const { frame } = get();
      get().setFrame(frame + delta);
    },

    setSeconds: (seconds) => {
      const { fps, frameCount } = get();
      // Compute frame from seconds, then clamp, then derive seconds back so
      // (frame, seconds) stays consistent after clamping.
      const rawFrame = Math.floor(seconds * fps + 1e-6);
      const frame = clampFrame(rawFrame, frameCount);
      set({ frame, seconds: frameToTime(frame, fps) });
    },

    setScrubbing: (b) => set({ scrubbing: b }),
    setPlaying: (b) => set({ playing: b }),
  }))
);

// ---------------------------------------------------------------------------
// Timeline viewport — zoom + horizontal scroll. Updates at human speed.
// ---------------------------------------------------------------------------

export interface ViewportState {
  /** First visible frame at the left edge of the viewport. */
  startFrame: number;
  /** Frames per visible pixel. Smaller = more zoom. */
  framesPerPixel: number;

  setViewport: (next: Partial<Pick<ViewportState, "startFrame" | "framesPerPixel">>) => void;
  /** Fit the entire video to ``widthPx``. */
  fit: (widthPx: number, frameCount: number) => void;
  /** Zoom toward an anchor frame; new fpp clamped to sensible bounds. */
  zoomToward: (anchorFrame: number, factor: number, widthPx: number, frameCount: number | null) => void;
  /** Recenter the viewport on a frame at the current zoom level. */
  centerOnFrame: (frame: number, widthPx: number) => void;
}

export const MIN_FRAMES_PER_PIXEL = 1 / 16; // 16 px per frame, deeply zoomed in
export const MAX_FRAMES_PER_PIXEL_FOR_FIT = 600; // ~10 min of 60fps fits in 1000px

export const useViewport = create<ViewportState>((set, get) => ({
  startFrame: 0,
  framesPerPixel: 1,

  setViewport: (next) => set(next),

  fit: (widthPx, frameCount) => {
    if (widthPx <= 0 || frameCount <= 0) return;
    const fpp = frameCount / widthPx;
    set({ startFrame: 0, framesPerPixel: Math.max(MIN_FRAMES_PER_PIXEL, fpp) });
  },

  zoomToward: (anchorFrame, factor, widthPx, frameCount) => {
    const { startFrame, framesPerPixel } = get();
    const maxFpp = frameCount && frameCount > 0 ? frameCount / Math.max(1, widthPx) : MAX_FRAMES_PER_PIXEL_FOR_FIT;
    const nextFpp = Math.max(MIN_FRAMES_PER_PIXEL, Math.min(maxFpp, framesPerPixel * factor));
    // Anchor: the pixel position of ``anchorFrame`` should stay constant.
    const anchorPx = (anchorFrame - startFrame) / framesPerPixel;
    const nextStart = anchorFrame - anchorPx * nextFpp;
    set({
      startFrame: Math.max(0, Math.floor(nextStart)),
      framesPerPixel: nextFpp,
    });
  },

  centerOnFrame: (frame, widthPx) => {
    if (widthPx <= 0) return;
    const { framesPerPixel } = get();
    const halfPx = widthPx / 2;
    const nextStart = Math.max(0, Math.floor(frame - halfPx * framesPerPixel));
    set({ startFrame: nextStart });
  },
}));

/** Helper: convert frame ↔ pixel under a given viewport+width. */
export function frameToPx(frame: number, vp: ViewportState): number {
  return (frame - vp.startFrame) / vp.framesPerPixel;
}
export function pxToFrame(px: number, vp: ViewportState): number {
  return Math.floor(vp.startFrame + px * vp.framesPerPixel);
}
