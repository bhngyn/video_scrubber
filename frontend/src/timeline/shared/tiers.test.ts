import { describe, it, expect } from "vitest";
import { pickThumbsTier, pickWaveformTier } from "./tiers";

describe("pickThumbsTier", () => {
  it("picks 5f when zoomed in (fpp < 5)", () => {
    expect(pickThumbsTier(0.1, 30)).toBe("5f");
    expect(pickThumbsTier(1, 30)).toBe("5f");
    expect(pickThumbsTier(4.999, 30)).toBe("5f");
  });

  it("picks 1s otherwise", () => {
    expect(pickThumbsTier(5, 30)).toBe("1s");
    expect(pickThumbsTier(50, 30)).toBe("1s");
    expect(pickThumbsTier(600, 30)).toBe("1s");
  });

  it("is independent of fps", () => {
    for (const fps of [24, 25, 29.97, 30, 59.94, 60]) {
      expect(pickThumbsTier(4.99, fps)).toBe("5f");
      expect(pickThumbsTier(5, fps)).toBe("1s");
    }
  });
});

describe("pickWaveformTier", () => {
  it.each([24, 25, 29.97, 30, 59.94, 60])("at fps=%s picks 10ms when fpp <= fps/10", (fps) => {
    expect(pickWaveformTier(fps / 10, fps)).toBe("10ms");
    expect(pickWaveformTier(fps / 10 - 0.0001, fps)).toBe("10ms");
    expect(pickWaveformTier(0.001, fps)).toBe("10ms");
  });

  it.each([24, 25, 29.97, 30, 59.94, 60])("at fps=%s picks 100ms when fps/10 < fpp <= fps", (fps) => {
    expect(pickWaveformTier(fps / 10 + 0.001, fps)).toBe("100ms");
    expect(pickWaveformTier(fps, fps)).toBe("100ms");
    expect(pickWaveformTier(fps / 2, fps)).toBe("100ms");
  });

  it.each([24, 25, 29.97, 30, 59.94, 60])("at fps=%s picks 1s when fpp > fps", (fps) => {
    expect(pickWaveformTier(fps + 0.001, fps)).toBe("1s");
    expect(pickWaveformTier(fps * 10, fps)).toBe("1s");
    expect(pickWaveformTier(600, fps)).toBe("1s");
  });

  it("boundaries are inclusive on the lower-tier side", () => {
    // The implementation uses `<=`, so exactly at the boundary picks the
    // finer tier. Lock that in.
    expect(pickWaveformTier(3, 30)).toBe("10ms"); // 30/10 == 3 exactly
    expect(pickWaveformTier(30, 30)).toBe("100ms"); // 30 == fps exactly
  });
});
