/**
 * Multi-resolution tier hook.
 *
 * Tracks which thumb / waveform tier the current viewport zoom calls for, and
 * triggers the TanStack Query hooks for both the active tier and the adjacent
 * finer tier. The adjacent-tier hook is in the cache before the user crosses
 * the zoom threshold, so swap is flicker-free.
 *
 * Both renderers (2D canvas + WebGL) consume this hook so the swap behaves
 * identically.
 */
import { useEffect, useState } from "react";

import { useViewport } from "@/store/playhead";
import { useThumbs, useWaveform } from "@/timeline/assets";
import {
  pickThumbsTier,
  pickWaveformTier,
  type ThumbsTier,
  type WaveformTier,
} from "./tiers";

export interface UseTiersResult {
  thumbsTier: ThumbsTier;
  waveformTier: WaveformTier;
  thumbs: ReturnType<typeof useThumbs>;
  thumbsAlt: ReturnType<typeof useThumbs>;
  waveform: ReturnType<typeof useWaveform>;
}

export function useTiers(
  incidentId: string,
  videoId: string,
  fps: number,
): UseTiersResult {
  const [thumbsTier, setThumbsTier] = useState<ThumbsTier>("1s");
  const [waveformTier, setWaveformTier] = useState<WaveformTier>("1s");

  // Always keep both thumb tiers warm. The "alt" hook is the one that *isn't*
  // currently active so its data is available as a fallback when the active
  // tier's job is still running or has failed (the lane prefers low-res to
  // empty). Activeness flips with the zoom threshold.
  const thumbs1s = useThumbs(incidentId, videoId, "1s", true);
  const thumbs5f = useThumbs(incidentId, videoId, "5f", true);
  const thumbs = thumbsTier === "1s" ? thumbs1s : thumbs5f;
  const thumbsAlt = thumbsTier === "1s" ? thumbs5f : thumbs1s;
  const waveform = useWaveform(incidentId, videoId, waveformTier, true);
  const wave100 = useWaveform(incidentId, videoId, "100ms", waveformTier === "1s");
  const wave10 = useWaveform(incidentId, videoId, "10ms", waveformTier === "100ms");

  // Touch the preloaders so TS doesn't tree-shake them; their queries fire
  // as a side-effect of the hook calls above.
  void wave100;
  void wave10;

  useEffect(() => {
    const choose = () => {
      const vp = useViewport.getState();
      setThumbsTier(pickThumbsTier(vp.framesPerPixel, fps));
      setWaveformTier(pickWaveformTier(vp.framesPerPixel, fps));
    };
    choose();
    const unsub = useViewport.subscribe(choose);
    return () => unsub();
  }, [fps]);

  return { thumbsTier, waveformTier, thumbs, thumbsAlt, waveform };
}
