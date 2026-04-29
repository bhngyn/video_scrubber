/**
 * Audio spike detection over the 1 s waveform tier.
 *
 * Why the 1 s tier specifically: spikes are a navigation aid that must be
 * stable across zoom, and counting / sorting them is cheap on the coarsest
 * data. Detection runs once per video load (memoized on the parsed buffer)
 * and feeds both the waveform-lane highlight and the ``]`` / ``[`` keyboard
 * navigation in VideoReview.
 *
 * Threshold is auto-tuned per video: top 5 % of buckets, with a 0.25 floor
 * (≈ −12 dBFS). The floor matters — pure percentile cutoff would surface
 * ambient noise on a quiet recording. Adjacent or 1-bucket-gap hot buckets
 * merge into one navigable span so a long loud event is one entry.
 */
import { useMemo } from "react";
import { useWaveform } from "./assets";
import type { WaveformData } from "@/util/waveform";

export interface Spike {
  /** Inclusive start of the span, in seconds from t=0. */
  startSeconds: number;
  /** Exclusive end of the span. */
  endSeconds: number;
  /** Inclusive start bucket index in the 1 s tier. */
  startBucket: number;
  /** Exclusive end bucket index. */
  endBucket: number;
  /** Loudest bucket inside the span, normalized to [0, 1]. */
  peakAmplitude: number;
}

export interface SpikeResult {
  spikes: Spike[];
  /** The amplitude cut-off actually used (after the floor was applied). */
  thresholdAmplitude: number;
  /** Always equals waveform.bucketSeconds for the 1 s tier (~1.0). */
  bucketSeconds: number;
}

export interface DetectSpikesOptions {
  /** 0..1; default 0.95 (top 5 %). */
  percentile?: number;
  /** 0..1; absolute floor on peakAmplitude; default 0.25 (~−12 dBFS). */
  minPeak?: number;
}

/**
 * Pure spike detector. Inputs are the parsed 1 s waveform; outputs are the
 * detected spans plus the threshold actually used.
 *
 * The merge rule: two hot buckets separated by 0 or 1 cold bucket belong to
 * the same span. A 2-or-more-bucket gap starts a new span. This collapses a
 * burst of door-bangs into one navigable event without bridging across
 * unrelated audio.
 */
export function detectSpikes(
  wf: WaveformData,
  options: DetectSpikesOptions = {},
): SpikeResult {
  const percentile = options.percentile ?? 0.95;
  const minPeak = options.minPeak ?? 0.25;
  const n = wf.numBuckets;

  if (n === 0) {
    return { spikes: [], thresholdAmplitude: minPeak, bucketSeconds: wf.bucketSeconds };
  }

  // Per-bucket peak amplitude in [0, 1].
  const scores = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lo = wf.peaks[i * 2];
    const hi = wf.peaks[i * 2 + 1];
    const peak = Math.max(Math.abs(lo), Math.abs(hi));
    scores[i] = peak / 32767;
  }

  // Adaptive cut-off — sorted-copy percentile, but never below the floor.
  const sorted = Float32Array.from(scores).sort();
  const cutIdx = Math.min(sorted.length - 1, Math.floor(sorted.length * percentile));
  const threshold = Math.max(minPeak, sorted[cutIdx] ?? minPeak);

  // Group hot buckets into spans, merging gaps ≤ 1.
  const spikes: Spike[] = [];
  let groupStart = -1;
  let groupEnd = -1;
  let groupPeak = 0;
  for (let i = 0; i < n; i++) {
    if (scores[i] < threshold) continue;
    if (groupStart === -1 || i - groupEnd > 2) {
      if (groupStart !== -1) {
        spikes.push(makeSpike(groupStart, groupEnd, groupPeak, wf.bucketSeconds));
      }
      groupStart = i;
      groupPeak = scores[i];
    }
    groupEnd = i;
    if (scores[i] > groupPeak) groupPeak = scores[i];
  }
  if (groupStart !== -1) {
    spikes.push(makeSpike(groupStart, groupEnd, groupPeak, wf.bucketSeconds));
  }

  return { spikes, thresholdAmplitude: threshold, bucketSeconds: wf.bucketSeconds };
}

function makeSpike(
  startBucket: number,
  endBucketInclusive: number,
  peak: number,
  bucketSeconds: number,
): Spike {
  return {
    startBucket,
    endBucket: endBucketInclusive + 1,
    startSeconds: startBucket * bucketSeconds,
    endSeconds: (endBucketInclusive + 1) * bucketSeconds,
    peakAmplitude: peak,
  };
}

/**
 * Returns a Uint8Array mask with one byte per 1 s bucket; mask[b] === 1 when
 * bucket ``b`` is inside any spike span. Lets the renderers do an O(1)
 * inside-spike check inside their per-pixel waveform loop.
 */
export function buildSpikeMask(result: SpikeResult, numBuckets: number): Uint8Array {
  const mask = new Uint8Array(numBuckets);
  for (const sp of result.spikes) {
    const start = Math.max(0, sp.startBucket);
    const end = Math.min(numBuckets, sp.endBucket);
    for (let b = start; b < end; b++) mask[b] = 1;
  }
  return mask;
}

/**
 * React hook: returns the spike result for a given video, recomputed only
 * when the underlying 1 s waveform buffer reference changes (which happens
 * once per video load thanks to TanStack Query's stable cache).
 *
 * Fires its own ``useWaveform("1s", true)`` query independent of the active
 * timeline tier — when the user is zoomed in the timeline picks 100ms or
 * 10ms, but spikes always come from the 1 s tier so navigation counts and
 * positions stay stable.
 */
export function useSpikes(incidentId: string, videoId: string): SpikeResult | null {
  const wf = useWaveform(incidentId, videoId, "1s", true);
  return useMemo(() => (wf.data ? detectSpikes(wf.data) : null), [wf.data]);
}

/**
 * Find the next spike strictly after ``seconds``. Returns null when there is
 * none. The caller (keyboard handler) decides whether to wrap or stop —
 * we stop, so an investigator at the last spike pressing ``]`` is a no-op.
 */
export function nextSpike(spikes: readonly Spike[], seconds: number): Spike | null {
  for (const sp of spikes) {
    if (sp.startSeconds > seconds + 1e-3) return sp;
  }
  return null;
}

export function prevSpike(spikes: readonly Spike[], seconds: number): Spike | null {
  let last: Spike | null = null;
  for (const sp of spikes) {
    if (sp.startSeconds < seconds - 1e-3) last = sp;
    else break;
  }
  return last;
}
