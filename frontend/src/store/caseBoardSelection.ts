/**
 * Case Board selection state.
 *
 * The activity rail (right column) is empty by default and renders one of
 * three inspectors when something is selected: a matching scene, a marker,
 * or a video. The store also tracks which tab the left column is on
 * (timeline / scenes / markers) so switching tabs doesn't reset selection.
 *
 * Note: "moment" in this codebase is a phash cluster — i.e. a *matching
 * scene* observed across cameras. The internal field names retain "moment"
 * for now to keep the diff surface tight; user-visible surfaces use
 * "matching scene" / "scene".
 *
 * `hoverMomentId` is intentionally separate from `selectedMomentId` so the
 * MasterTimeline can highlight cross-lane phash bands on hover without
 * clobbering the inspector selection. Hover is set by the timeline mark
 * mouseenter/leave handlers and by the scenes-tab row hover.
 */
import { create } from "zustand";

export type CaseBoardTab =
  | "timeline"
  | "scenes"
  | "repeats"
  | "markers"
  | "types";

interface CaseBoardSelectionState {
  tab: CaseBoardTab;
  setTab: (tab: CaseBoardTab) => void;

  // Mutually exclusive selection types. Setting one clears the others.
  selectedMomentId: string | null;
  selectedMarkerId: string | null;
  selectedVideoId: string | null;
  /** Stable client-side ID for the currently-selected repeat band, so the
   *  right rail can render its inspector. Encoded as
   *  ``<groupIndex>:<bandIndex>`` since bands themselves don't carry IDs. */
  selectedRepeatBandId: string | null;

  selectMoment: (id: string | null) => void;
  selectMarker: (id: string | null) => void;
  selectVideo: (id: string | null) => void;
  selectRepeatBand: (id: string | null) => void;
  clearSelection: () => void;

  // Hover, used by MasterTimeline to brighten matching marks across lanes.
  hoverMomentId: string | null;
  setHoverMoment: (id: string | null) => void;

  // Threshold for the scene-match query. Cosine similarity 0..1 over DINOv2
  // frame embeddings — higher = stronger required similarity. Lives here so
  // the slider in the Scenes tab can drive the master timeline's mark
  // density too. Renders only in modes/tabs that surface scene matches
  // (Browse Timeline/Scenes, Mark, Compose); the value is global regardless.
  threshold: number;
  setThreshold: (n: number) => void;

  /** Hamming threshold for the repeated-segment query (0..32, lower =
   *  stricter — different scale from the cosine ``threshold`` above, so
   *  these stay separate). Lives in the store rather than the panel so the
   *  Mark-mode RepeatStrip reads the same value the panel slider sets. */
  repeatsHammingThreshold: number;
  setRepeatsHammingThreshold: (n: number) => void;

  /** Minimum band duration (seconds, on either axis) to surface as a
   *  repeated segment. Below this we're looking at single-sample noise. */
  repeatsMinSegmentSeconds: number;
  setRepeatsMinSegmentSeconds: (n: number) => void;

  // Multi-angle player visibility. One id at a time; clearing it dismisses.
  multiAngleMomentId: string | null;
  openMultiAngle: (momentId: string) => void;
  closeMultiAngle: () => void;
}

/** Default cosine similarity for the scene-match service. Tuned for "same
 *  scene" on DINOv2 ViT-S/14 — see the matching constant in
 *  ``backend/app/services/scene_matches.py``. */
export const DEFAULT_THRESHOLD = 0.85;
export const MIN_THRESHOLD = 0.5;
export const MAX_THRESHOLD = 1.0;

/** Defaults for the repeated-segment query — see the matching constants in
 *  ``backend/app/services/repeated_segments.py``. The Hamming axis is
 *  bounded server-side at 32 (anything above is mostly noise). */
export const DEFAULT_REPEATS_HAMMING = 8;
export const MIN_REPEATS_HAMMING = 0;
export const MAX_REPEATS_HAMMING = 32;
export const DEFAULT_REPEATS_MIN_SEGMENT_S = 10;
export const MIN_REPEATS_MIN_SEGMENT_S = 5;
export const MAX_REPEATS_MIN_SEGMENT_S = 60;

export const useCaseBoardSelection = create<CaseBoardSelectionState>((set) => ({
  tab: "timeline",
  setTab: (tab) => set({ tab }),

  selectedMomentId: null,
  selectedMarkerId: null,
  selectedVideoId: null,
  selectedRepeatBandId: null,

  selectMoment: (id) =>
    set({
      selectedMomentId: id,
      selectedMarkerId: null,
      selectedVideoId: null,
      selectedRepeatBandId: null,
    }),
  selectMarker: (id) =>
    set({
      selectedMomentId: null,
      selectedMarkerId: id,
      selectedVideoId: null,
      selectedRepeatBandId: null,
    }),
  selectVideo: (id) =>
    set({
      selectedMomentId: null,
      selectedMarkerId: null,
      selectedVideoId: id,
      selectedRepeatBandId: null,
    }),
  selectRepeatBand: (id) =>
    set({
      selectedMomentId: null,
      selectedMarkerId: null,
      selectedVideoId: null,
      selectedRepeatBandId: id,
    }),
  clearSelection: () =>
    set({
      selectedMomentId: null,
      selectedMarkerId: null,
      selectedVideoId: null,
      selectedRepeatBandId: null,
    }),

  hoverMomentId: null,
  setHoverMoment: (id) => set({ hoverMomentId: id }),

  threshold: DEFAULT_THRESHOLD,
  setThreshold: (n) =>
    set({ threshold: Math.max(MIN_THRESHOLD, Math.min(MAX_THRESHOLD, n)) }),

  repeatsHammingThreshold: DEFAULT_REPEATS_HAMMING,
  setRepeatsHammingThreshold: (n) =>
    set({
      repeatsHammingThreshold: Math.max(
        MIN_REPEATS_HAMMING,
        Math.min(MAX_REPEATS_HAMMING, Math.round(n)),
      ),
    }),

  repeatsMinSegmentSeconds: DEFAULT_REPEATS_MIN_SEGMENT_S,
  setRepeatsMinSegmentSeconds: (n) =>
    set({
      repeatsMinSegmentSeconds: Math.max(
        MIN_REPEATS_MIN_SEGMENT_S,
        Math.min(MAX_REPEATS_MIN_SEGMENT_S, Math.round(n)),
      ),
    }),

  multiAngleMomentId: null,
  openMultiAngle: (id) => set({ multiAngleMomentId: id }),
  closeMultiAngle: () => set({ multiAngleMomentId: null }),
}));
