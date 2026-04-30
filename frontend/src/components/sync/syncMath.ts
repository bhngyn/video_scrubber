/**
 * Math helpers for the manual sync timeline.
 *
 * `offset_frames` on a SyncMember is stored in the **member's** native fps —
 * see SyncReview's seek formula `(playhead_seconds - offset_frames / fps)`.
 * We never normalize to a single rate; conversions happen at the seam.
 */

/**
 * Compute new offset_frames for member Y so its `markerYFrame` lands at the
 * same master time as `markerXFrame` on member X (the reference). The
 * reference's own offset is left untouched.
 */
export function computeSnapOffset(args: {
  fpsX: number;
  markerXFrame: number;
  offsetX: number;
  fpsY: number;
  markerYFrame: number;
}): number {
  const { fpsX, markerXFrame, offsetX, fpsY, markerYFrame } = args;
  if (fpsX <= 0 || fpsY <= 0) return 0;
  const masterSeconds = (markerXFrame + offsetX) / fpsX;
  return Math.round(fpsY * (masterSeconds - markerYFrame / fpsY));
}

/** Format an offset as a signed seconds string with ms precision. */
export function formatOffsetSeconds(offsetFrames: number, fps: number): string {
  if (fps <= 0) return "0.000s";
  const sec = offsetFrames / fps;
  const sign = sec >= 0 ? "+" : "-";
  return `${sign}${Math.abs(sec).toFixed(3)}s`;
}
