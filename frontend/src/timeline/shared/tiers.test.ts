import { describe, it, expect } from "vitest";
import { pickThumbsTier, pickWaveformTier, thumbTileIndex } from "./tiers";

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

describe("thumbTileIndex", () => {
  describe("1s tier — legacy fallback (interval_seconds null/undefined)", () => {
    it("maps frame 0 to tile 0", () => {
      expect(thumbTileIndex(0, 30, "1s", 100, null, null)).toBe(0);
    });

    it("maps frames within the first second to tile 0 (legacy 1.0 s stride)", () => {
      expect(thumbTileIndex(29, 30, "1s", 100, null, null)).toBe(0);
    });

    it("maps frame 30 (exactly 1 s at 30 fps) to tile 1", () => {
      expect(thumbTileIndex(30, 30, "1s", 100, null, null)).toBe(1);
    });

    it("clamps to count-1 at the end", () => {
      expect(thumbTileIndex(9000, 30, "1s", 10, null, null)).toBe(9);
    });
  });

  describe("1s tier — adaptive interval_seconds", () => {
    // Worker uses ~8 s stride for a long video so the sprite stays within
    // the tile cap. frame 240 at 30 fps = 8 s → tile index 1.
    it("frame 240 at 30 fps with interval_seconds=8 maps to tile 1", () => {
      expect(thumbTileIndex(240, 30, "1s", 1000, 8, null)).toBe(1);
    });

    it("frame 0 with interval_seconds=8 maps to tile 0", () => {
      expect(thumbTileIndex(0, 30, "1s", 1000, 8, null)).toBe(0);
    });

    it("frame 239 (just under 8 s) with interval_seconds=8 maps to tile 0", () => {
      // 239 / 30 = 7.966... s → floor(7.966 / 8) = 0
      expect(thumbTileIndex(239, 30, "1s", 1000, 8, null)).toBe(0);
    });

    it("frame 480 (16 s) with interval_seconds=8 maps to tile 2", () => {
      expect(thumbTileIndex(480, 30, "1s", 1000, 8, null)).toBe(2);
    });

    it("works with fractional fps (29.97)", () => {
      // frame 236 / 29.97 ≈ 7.875 s → floor(7.875 / 7.91) = 0  (still tile 0)
      expect(thumbTileIndex(236, 29.97, "1s", 1000, 7.91, null)).toBe(0);
      // frame 237 / 29.97 ≈ 7.908 s → floor(7.908 / 7.91) = 0  (just under 1×)
      expect(thumbTileIndex(237, 29.97, "1s", 1000, 7.91, null)).toBe(0);
      // frame 238 / 29.97 ≈ 7.941 s → floor(7.941 / 7.91) = 1  (crosses boundary)
      expect(thumbTileIndex(238, 29.97, "1s", 1000, 7.91, null)).toBe(1);
    });
  });

  describe("5f tier — legacy fallback (interval_frames null/undefined)", () => {
    it("maps frames 0-4 to tile 0 (legacy 5-frame stride)", () => {
      for (let f = 0; f < 5; f++) {
        expect(thumbTileIndex(f, 30, "5f", 1000, null, null)).toBe(0);
      }
    });

    it("maps frame 5 to tile 1", () => {
      expect(thumbTileIndex(5, 30, "5f", 1000, null, null)).toBe(1);
    });

    it("maps frame 10 to tile 2", () => {
      expect(thumbTileIndex(10, 30, "5f", 1000, null, null)).toBe(2);
    });

    it("clamps to count-1", () => {
      expect(thumbTileIndex(9000, 30, "5f", 10, null, null)).toBe(9);
    });
  });

  describe("5f tier — adaptive interval_frames", () => {
    it("frame 0 maps to tile 0 with stride 3", () => {
      expect(thumbTileIndex(0, 30, "5f", 1000, null, 3)).toBe(0);
    });

    it("frame 3 maps to tile 1 with stride 3", () => {
      expect(thumbTileIndex(3, 30, "5f", 1000, null, 3)).toBe(1);
    });

    it("frame 2 maps to tile 0 with stride 3", () => {
      expect(thumbTileIndex(2, 30, "5f", 1000, null, 3)).toBe(0);
    });

    it("wider stride 10: frame 10 maps to tile 1", () => {
      expect(thumbTileIndex(10, 30, "5f", 1000, null, 10)).toBe(1);
      expect(thumbTileIndex(9, 30, "5f", 1000, null, 10)).toBe(0);
    });
  });

  describe("edge cases", () => {
    it("returns 0 when count is 0", () => {
      expect(thumbTileIndex(500, 30, "1s", 0, null, null)).toBe(0);
    });

    it("returns 0 for frame 0 regardless of tier or intervals", () => {
      expect(thumbTileIndex(0, 30, "1s", 100, 7.91, null)).toBe(0);
      expect(thumbTileIndex(0, 30, "5f", 100, null, 3)).toBe(0);
    });
  });
});
