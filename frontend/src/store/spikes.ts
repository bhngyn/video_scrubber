/**
 * UI-side mirror of the latest SpikeResult. The spike result lives in a
 * memoized hook (``useSpikes``), but the keyboard handler in VideoReview
 * runs outside React and can't call hooks — it reads the latest result via
 * ``useSpikesStore.getState()`` instead. The component that owns useSpikes
 * is responsible for syncing it into this store with a useEffect.
 */
import { create } from "zustand";
import type { SpikeResult } from "@/timeline/spikes";

export interface SpikesState {
  result: SpikeResult | null;
  set: (r: SpikeResult | null) => void;
}

export const useSpikesStore = create<SpikesState>((set) => ({
  result: null,
  set: (r) => set({ result: r }),
}));
