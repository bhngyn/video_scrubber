/**
 * Frame ↔ time conversions. CLAUDE.md is explicit:
 *
 *   "Frame number is the source of truth, not timestamp. Markers store both,
 *    but on conflict frame number wins. Premiere XML export uses frames.
 *    Never round timestamps when computing frame numbers — use the source FPS
 *    exactly."
 *
 * Use ``timeToFrame`` everywhere; never ``Math.round(t * fps)``. The +1e-6 nudge
 * keeps boundary times (e.g. ``1.0 / fps`` from ``frameToTime``) on the correct
 * frame after IEEE-754 rounding.
 */

export function timeToFrame(seconds: number, fps: number): number {
  if (!Number.isFinite(seconds) || !Number.isFinite(fps) || fps <= 0) return 0;
  if (seconds < 0) return 0;
  return Math.floor(seconds * fps + 1e-6);
}

export function frameToTime(frame: number, fps: number): number {
  if (!Number.isFinite(frame) || !Number.isFinite(fps) || fps <= 0) return 0;
  if (frame < 0) return 0;
  return frame / fps;
}

export function clampFrame(frame: number, frameCount: number | null): number {
  if (!frameCount || frameCount <= 0) return Math.max(0, Math.floor(frame));
  return Math.max(0, Math.min(frameCount - 1, Math.floor(frame)));
}

/** ``HH:MM:SS.mmm`` (always 3 millisecond digits). */
export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = seconds;
  const ms = Math.floor((total - Math.floor(total)) * 1000);
  const s = Math.floor(total) % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pp = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pp(h)}:${pp(m)}:${pp(s)}.${pp(ms, 3)}`;
}

/** ``f12345`` — investigators' shorthand. */
export function formatFrameLabel(frame: number): string {
  if (!Number.isFinite(frame) || frame < 0) frame = 0;
  return `f${Math.floor(frame)}`;
}

export interface FrameTime {
  frame: number;
  seconds: number;
}

/** Build a (frame, seconds) pair from either input. ``frame`` wins. */
export function makeFrameTime(opts: {
  frame?: number;
  seconds?: number;
  fps: number;
}): FrameTime {
  if (opts.frame != null) {
    return { frame: opts.frame, seconds: frameToTime(opts.frame, opts.fps) };
  }
  if (opts.seconds != null) {
    return {
      frame: timeToFrame(opts.seconds, opts.fps),
      seconds: opts.seconds,
    };
  }
  return { frame: 0, seconds: 0 };
}
