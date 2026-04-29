import { describe, it, expect } from "vitest";
import {
  HEADER_LEN,
  PAIR_LEN,
  WAVEFORM_MAGIC,
  WAVEFORM_VERSION,
  parseWaveform,
  WaveformParseError,
} from "./waveform";

/**
 * Build a synthetic waveform buffer matching the Python writer exactly.
 * If this assertion ever drifts from the Python side, fail loudly.
 */
function build(channels: number, sampleRate: number, bucketSamples: number, pairs: Array<[number, number]>) {
  const numBuckets = pairs.length;
  const buf = new ArrayBuffer(HEADER_LEN + numBuckets * channels * PAIR_LEN);
  const view = new DataView(buf);
  // magic "SWAV"
  for (let i = 0; i < 4; i++) view.setUint8(i, WAVEFORM_MAGIC.charCodeAt(i));
  view.setUint8(4, WAVEFORM_VERSION);
  view.setUint8(5, channels);
  view.setUint32(6, sampleRate, true);
  view.setUint32(10, bucketSamples, true);
  view.setUint32(14, numBuckets, true);
  let off = HEADER_LEN;
  for (const [lo, hi] of pairs) {
    view.setInt16(off, lo, true);
    view.setInt16(off + 2, hi, true);
    off += 4;
  }
  return buf;
}

describe("parseWaveform", () => {
  it("round-trips a small synthetic buffer", () => {
    const buf = build(1, 48_000, 4_800, [
      [-100, 200],
      [-32_768, 32_767],
      [0, 0],
    ]);
    const wf = parseWaveform(buf);
    expect(wf.version).toBe(1);
    expect(wf.channels).toBe(1);
    expect(wf.sampleRate).toBe(48_000);
    expect(wf.bucketSamples).toBe(4_800);
    expect(wf.numBuckets).toBe(3);
    expect(wf.bucketSeconds).toBeCloseTo(0.1, 6);
    expect(Array.from(wf.peaks)).toEqual([
      -100, 200,
      -32_768, 32_767,
      0, 0,
    ]);
  });

  it("rejects bad magic", () => {
    const buf = build(1, 48_000, 4_800, [[0, 0]]);
    new DataView(buf).setUint8(0, 0x00);
    expect(() => parseWaveform(buf)).toThrow(WaveformParseError);
  });

  it("rejects bad version", () => {
    const buf = build(1, 48_000, 4_800, [[0, 0]]);
    new DataView(buf).setUint8(4, 99);
    expect(() => parseWaveform(buf)).toThrow(WaveformParseError);
  });

  it("rejects a truncated body", () => {
    const buf = build(1, 48_000, 4_800, [[0, 0], [0, 0]]);
    // Drop 2 bytes from the body
    const truncated = buf.slice(0, buf.byteLength - 2);
    expect(() => parseWaveform(truncated)).toThrow(WaveformParseError);
  });
});
