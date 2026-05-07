/**
 * Multi-resolution tier picker. Anchored to ``framesPerPixel``: as the
 * investigator zooms in, we swap to a finer-grained thumb / waveform tier so
 * we don't repeat the same low-resolution data.
 *
 * Both renderers (2D canvas + WebGL) consume these. The chosen tier drives
 * which TanStack Query hook is "active" — the adjacent tier is always
 * preloaded in the background so swap is flicker-free.
 */

export type ThumbsTier = "1s" | "5f";
export type WaveformTier = "1s" | "100ms" | "10ms";

export function pickThumbsTier(fpp: number, _fps: number): ThumbsTier {
  // 1s thumb spans `fps` frames. We want at most one thumb per pixel-wide tile.
  // If fpp < 5 (zoomed in a lot), prefer 5f so we don't repeat tiles.
  if (fpp < 5) return "5f";
  return "1s";
}

export function pickWaveformTier(fpp: number, fps: number): WaveformTier {
  // 1s @ fps frames. 100ms @ fps/10. 10ms @ fps/100.
  if (fpp <= fps / 10) return "10ms"; // very zoomed in
  if (fpp <= fps) return "100ms"; // medium zoom
  return "1s"; // wide
}

/**
 * Compute the 0-based tile index for a given frame within a sprite manifest.
 *
 * Long videos need a wider sampling stride — the worker writes the actual
 * stride into `interval_seconds` (1s tier) or `interval_frames` (5f tier).
 * We fall back to the legacy hard-coded values when these fields are absent so
 * old derived data continues to work.
 *
 * @param frame      Source frame number (0-based)
 * @param fps        Video frame rate (used for the 1s-tier calculation only)
 * @param tier       Which sprite tier we're indexing into
 * @param count      Total tile count from the manifest (used to clamp the result)
 * @param intervalSeconds  manifest.interval_seconds (null/undefined → legacy 1.0 s)
 * @param intervalFrames   manifest.interval_frames  (null/undefined → legacy 5 frames)
 */
export function thumbTileIndex(
  frame: number,
  fps: number,
  tier: ThumbsTier,
  count: number,
  intervalSeconds?: number | null,
  intervalFrames?: number | null,
): number {
  if (count <= 0) return 0;
  let idx: number;
  if (tier === "1s") {
    // Interval is expressed in seconds. Convert frame → seconds, then divide.
    const strideSeconds = intervalSeconds ?? 1.0;
    const seconds = frame / Math.max(1, fps);
    idx = Math.floor(seconds / strideSeconds);
  } else {
    // 5f tier: interval is expressed in frames.
    const strideFrames = intervalFrames ?? 5;
    idx = Math.floor(frame / Math.max(1, strideFrames));
  }
  return Math.max(0, Math.min(count - 1, idx));
}
