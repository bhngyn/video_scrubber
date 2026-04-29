/**
 * Lane height constants for the timeline. Both the 2D and WebGL renderers
 * import these — keep them in lockstep, since CLAUDE.md hardcodes the
 * "re-use lane heights" rule for the WebGL port.
 */

export const LANE_RULER_H = 24;
export const LANE_THUMBS_H = 60;
export const LANE_WAVE_H = 48;
export const LANE_MOTION_H = 24;
export const LANE_MARKERS_H = 32;

/** Width of the left-hand label gutter that names each lane. */
export const LANE_GUTTER_W = 56;

export const TOTAL_H =
  LANE_RULER_H + LANE_THUMBS_H + LANE_WAVE_H + LANE_MOTION_H + LANE_MARKERS_H;

export const LANE_OFFSETS = {
  ruler: 0,
  thumbs: LANE_RULER_H,
  wave: LANE_RULER_H + LANE_THUMBS_H,
  motion: LANE_RULER_H + LANE_THUMBS_H + LANE_WAVE_H,
  markers: LANE_RULER_H + LANE_THUMBS_H + LANE_WAVE_H + LANE_MOTION_H,
  total: TOTAL_H,
} as const;
