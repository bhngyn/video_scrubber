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
