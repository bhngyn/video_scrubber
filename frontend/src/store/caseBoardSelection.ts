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

export type CaseBoardTab = "timeline" | "scenes" | "markers" | "types";

interface CaseBoardSelectionState {
  tab: CaseBoardTab;
  setTab: (tab: CaseBoardTab) => void;

  // Mutually exclusive selection types. Setting one clears the others.
  selectedMomentId: string | null;
  selectedMarkerId: string | null;
  selectedVideoId: string | null;

  selectMoment: (id: string | null) => void;
  selectMarker: (id: string | null) => void;
  selectVideo: (id: string | null) => void;
  clearSelection: () => void;

  // Hover, used by MasterTimeline to brighten matching marks across lanes.
  hoverMomentId: string | null;
  setHoverMoment: (id: string | null) => void;

  // Threshold for the scene-match query. Lives here so the slider in the
  // Moments tab can drive the master timeline's mark density too.
  threshold: number;
  setThreshold: (n: number) => void;

  // Multi-angle player visibility. One id at a time; clearing it dismisses.
  multiAngleMomentId: string | null;
  openMultiAngle: (momentId: string) => void;
  closeMultiAngle: () => void;
}

export const DEFAULT_THRESHOLD = 10;

export const useCaseBoardSelection = create<CaseBoardSelectionState>((set) => ({
  tab: "timeline",
  setTab: (tab) => set({ tab }),

  selectedMomentId: null,
  selectedMarkerId: null,
  selectedVideoId: null,

  selectMoment: (id) =>
    set({
      selectedMomentId: id,
      selectedMarkerId: null,
      selectedVideoId: null,
    }),
  selectMarker: (id) =>
    set({
      selectedMomentId: null,
      selectedMarkerId: id,
      selectedVideoId: null,
    }),
  selectVideo: (id) =>
    set({
      selectedMomentId: null,
      selectedMarkerId: null,
      selectedVideoId: id,
    }),
  clearSelection: () =>
    set({
      selectedMomentId: null,
      selectedMarkerId: null,
      selectedVideoId: null,
    }),

  hoverMomentId: null,
  setHoverMoment: (id) => set({ hoverMomentId: id }),

  threshold: DEFAULT_THRESHOLD,
  setThreshold: (n) => set({ threshold: Math.max(0, Math.min(64, Math.round(n))) }),

  multiAngleMomentId: null,
  openMultiAngle: (id) => set({ multiAngleMomentId: id }),
  closeMultiAngle: () => set({ multiAngleMomentId: null }),
}));
