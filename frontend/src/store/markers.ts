/**
 * UI-side marker state: which marker is selected, in/out scratch state for
 * segment marker creation. Persisted markers live in TanStack Query.
 */
import { create } from "zustand";

export interface MarkerSelectionState {
  selectedId: string | null;
  /** Frame of the in-point set via ``I`` while waiting for ``O``. */
  pendingInFrame: number | null;
  pendingInSeconds: number | null;

  setSelected: (id: string | null) => void;
  setPendingIn: (frame: number, seconds: number) => void;
  clearPendingIn: () => void;
}

export const useMarkerSelection = create<MarkerSelectionState>((set) => ({
  selectedId: null,
  pendingInFrame: null,
  pendingInSeconds: null,

  setSelected: (id) => set({ selectedId: id }),
  setPendingIn: (frame, seconds) =>
    set({ pendingInFrame: frame, pendingInSeconds: seconds }),
  clearPendingIn: () => set({ pendingInFrame: null, pendingInSeconds: null }),
}));
