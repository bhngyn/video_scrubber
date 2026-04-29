import { describe, it, expect } from "vitest";
import {
  buildSpikeMask,
  detectSpikes,
  nextSpike,
  prevSpike,
} from "./spikes";
import type { WaveformData } from "@/util/waveform";

/**
 * Build a synthetic 1 s waveform with the given per-bucket amplitudes
 * (where 1.0 == int16 max). Lets the test cases describe loudness as
 * normalized values directly.
 */
function makeWaveform(amps: number[]): WaveformData {
  const peaks = new Int16Array(amps.length * 2);
  for (let i = 0; i < amps.length; i++) {
    const v = Math.round(amps[i] * 32767);
    peaks[i * 2] = -v;
    peaks[i * 2 + 1] = v;
  }
  return {
    version: 1,
    channels: 1,
    sampleRate: 48000,
    bucketSamples: 48000,
    numBuckets: amps.length,
    bucketSeconds: 1,
    peaks,
  };
}

describe("detectSpikes", () => {
  it("returns no spikes for a silent waveform", () => {
    const wf = makeWaveform(new Array(50).fill(0));
    const result = detectSpikes(wf);
    expect(result.spikes).toEqual([]);
  });

  it("returns no spikes when nothing exceeds the floor, regardless of percentile", () => {
    // Every bucket at 0.10 — top 5 % is still 0.10, but the floor is 0.25.
    const wf = makeWaveform(new Array(40).fill(0.1));
    const result = detectSpikes(wf);
    expect(result.spikes).toEqual([]);
    expect(result.thresholdAmplitude).toBe(0.25);
  });

  it("collapses a single fat hot span into one spike", () => {
    const amps = new Array(30).fill(0.05);
    for (let i = 5; i <= 10; i++) amps[i] = 0.9;
    const wf = makeWaveform(amps);
    const result = detectSpikes(wf);
    expect(result.spikes.length).toBe(1);
    const [s] = result.spikes;
    expect(s.startBucket).toBe(5);
    expect(s.endBucket).toBe(11);
    expect(s.startSeconds).toBe(5);
    expect(s.endSeconds).toBe(11);
    expect(s.peakAmplitude).toBeCloseTo(0.9, 2);
  });

  it("merges two spikes separated by 1 cold bucket", () => {
    const amps = new Array(30).fill(0.05);
    amps[10] = 0.9;
    amps[12] = 0.9; // gap of 1 cold bucket at index 11
    const wf = makeWaveform(amps);
    const result = detectSpikes(wf);
    expect(result.spikes.length).toBe(1);
    expect(result.spikes[0].startBucket).toBe(10);
    expect(result.spikes[0].endBucket).toBe(13);
  });

  it("does not merge two spikes separated by 3 cold buckets", () => {
    const amps = new Array(30).fill(0.05);
    amps[10] = 0.9;
    amps[14] = 0.9; // gap of 3 cold buckets (11, 12, 13)
    const wf = makeWaveform(amps);
    const result = detectSpikes(wf);
    expect(result.spikes.length).toBe(2);
    expect(result.spikes[0].startBucket).toBe(10);
    expect(result.spikes[0].endBucket).toBe(11);
    expect(result.spikes[1].startBucket).toBe(14);
    expect(result.spikes[1].endBucket).toBe(15);
  });

  it("uses the negative side of the bucket pair when louder than the positive side", () => {
    const peaks = new Int16Array(20);
    // Bucket 5: large negative, small positive.
    peaks[10] = -32000;
    peaks[11] = 100;
    const wf: WaveformData = {
      version: 1,
      channels: 1,
      sampleRate: 48000,
      bucketSamples: 48000,
      numBuckets: 10,
      bucketSeconds: 1,
      peaks,
    };
    const result = detectSpikes(wf);
    expect(result.spikes.length).toBe(1);
    expect(result.spikes[0].startBucket).toBe(5);
    expect(result.spikes[0].peakAmplitude).toBeGreaterThan(0.95);
  });

  it("keeps bucket-second mapping correct for non-1s buckets", () => {
    const wf = makeWaveform(new Array(20).fill(0));
    wf.bucketSeconds = 0.1; // pretend this is a 100 ms tier
    wf.peaks[5 * 2] = -30000;
    wf.peaks[5 * 2 + 1] = 30000;
    const result = detectSpikes(wf);
    expect(result.spikes.length).toBe(1);
    expect(result.spikes[0].startSeconds).toBeCloseTo(0.5, 6);
    expect(result.spikes[0].endSeconds).toBeCloseTo(0.6, 6);
  });
});

describe("buildSpikeMask", () => {
  it("marks every bucket inside a spike span and nothing else", () => {
    const wf = makeWaveform([0.05, 0.05, 0.9, 0.9, 0.05, 0.05, 0.9, 0.05]);
    const result = detectSpikes(wf);
    const mask = buildSpikeMask(result, wf.numBuckets);
    expect(Array.from(mask)).toEqual([0, 0, 1, 1, 0, 0, 1, 0]);
  });
});

describe("nextSpike / prevSpike", () => {
  const spikes = [
    { startSeconds: 5, endSeconds: 6, startBucket: 5, endBucket: 6, peakAmplitude: 0.9 },
    { startSeconds: 10, endSeconds: 11, startBucket: 10, endBucket: 11, peakAmplitude: 0.9 },
    { startSeconds: 20, endSeconds: 21, startBucket: 20, endBucket: 21, peakAmplitude: 0.9 },
  ];

  it("nextSpike returns the first spike strictly after the playhead", () => {
    expect(nextSpike(spikes, 0)?.startSeconds).toBe(5);
    expect(nextSpike(spikes, 5)?.startSeconds).toBe(10);
    expect(nextSpike(spikes, 19.9)?.startSeconds).toBe(20);
    expect(nextSpike(spikes, 20)).toBeNull();
  });

  it("prevSpike returns the last spike strictly before the playhead", () => {
    expect(prevSpike(spikes, 25)?.startSeconds).toBe(20);
    expect(prevSpike(spikes, 11)?.startSeconds).toBe(10);
    expect(prevSpike(spikes, 5)).toBeNull();
    expect(prevSpike(spikes, 0)).toBeNull();
  });
});
