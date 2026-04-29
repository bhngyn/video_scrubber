/**
 * Marker hit-testing for the timeline markers lane.
 *
 * Pure function — no DOM, no canvas, no React. Both renderers and the
 * incident-page mini-strip share this so the click semantics are identical.
 *
 * Order: segments first (wider hit area), then nearest point within ±6 px.
 */
import type { ViewportState } from "@/store/playhead";
import type { MarkerRead } from "@/lib/types";

export const MARKER_HIT_PX = 6;

export function pickMarkerAt(
  x: number,
  markers: MarkerRead[],
  vp: ViewportState,
): MarkerRead | null {
  for (const m of markers) {
    if (m.kind !== "segment" || m.end_frame == null) continue;
    const x0 = (m.start_frame - vp.startFrame) / vp.framesPerPixel;
    const x1 = (m.end_frame - vp.startFrame) / vp.framesPerPixel;
    if (x >= x0 - 1 && x <= x1 + 1) return m;
  }
  for (const m of markers) {
    if (m.kind !== "point") continue;
    const x0 = (m.start_frame - vp.startFrame) / vp.framesPerPixel;
    if (Math.abs(x - x0) <= MARKER_HIT_PX) return m;
  }
  return null;
}
