import { describe, expect, it } from "vitest";
import {
  computeBatchSyncAtMoment,
  computeSnapOffset,
  formatOffsetSeconds,
} from "./syncMath";

describe("computeSnapOffset", () => {
  it("aligns at the same fps with reference offset 0", () => {
    // Marker A at frame 100 on fps 30 → master t = 3.333s.
    // Marker B at frame 250 on fps 30 → member t = 8.333s.
    // offset_B should make master_t - offset_B/fps = member_t = 8.333.
    // So offset_B = (3.333 - 8.333) * 30 = -150 frames.
    const got = computeSnapOffset({
      fpsX: 30,
      markerXFrame: 100,
      offsetX: 0,
      fpsY: 30,
      markerYFrame: 250,
    });
    expect(got).toBe(-150);
  });

  it("respects a non-zero reference offset", () => {
    // Reference X already shifted +60 frames; same alignment math should hold.
    const got = computeSnapOffset({
      fpsX: 30,
      markerXFrame: 100,
      offsetX: 60,
      fpsY: 30,
      markerYFrame: 250,
    });
    // master_t = (100 + 60) / 30 = 5.333. member_t = 250/30 = 8.333.
    // offset_B = 30 * (5.333 - 8.333) = -90 frames.
    expect(got).toBe(-90);
  });

  it("converts fps differences correctly", () => {
    // fps 30 ref, fps 60 target.
    // master_t = 90/30 = 3.0s. target marker at frame 240 / 60 = 4.0s.
    // offset_B = 60 * (3 - 4) = -60.
    const got = computeSnapOffset({
      fpsX: 30,
      markerXFrame: 90,
      offsetX: 0,
      fpsY: 60,
      markerYFrame: 240,
    });
    expect(got).toBe(-60);
  });

  it("returns 0 for invalid fps", () => {
    expect(
      computeSnapOffset({
        fpsX: 0,
        markerXFrame: 100,
        offsetX: 0,
        fpsY: 30,
        markerYFrame: 0,
      })
    ).toBe(0);
  });
});

describe("computeBatchSyncAtMoment", () => {
  it("aligns multiple members to the anchor's currently-displayed frame", () => {
    const offsets = computeBatchSyncAtMoment({
      anchor: { memberId: "A", fps: 30, displayedFrame: 100, offsetFrames: 0 },
      others: [
        { memberId: "B", fps: 30, displayedFrame: 250 },
        { memberId: "C", fps: 30, displayedFrame: 40 },
      ],
    });
    // master_t = 100/30. B: 30 * (master_t - 250/30) = -150.
    // C: 30 * (master_t - 40/30) = +60.
    expect(offsets).toEqual({ B: -150, C: 60 });
  });

  it("respects a non-zero anchor offset", () => {
    const offsets = computeBatchSyncAtMoment({
      anchor: { memberId: "A", fps: 30, displayedFrame: 100, offsetFrames: 60 },
      others: [{ memberId: "B", fps: 30, displayedFrame: 250 }],
    });
    // master_t = (100+60)/30 = 5.333. B offset = 30 * (5.333 - 8.333) = -90.
    expect(offsets).toEqual({ B: -90 });
  });

  it("handles mixed fps", () => {
    const offsets = computeBatchSyncAtMoment({
      anchor: { memberId: "A", fps: 30, displayedFrame: 90, offsetFrames: 0 },
      others: [
        { memberId: "B", fps: 60, displayedFrame: 240 },
        { memberId: "C", fps: 24, displayedFrame: 48 },
      ],
    });
    // anchor master_t = 3.0. B: 60*(3 - 4) = -60. C: 24*(3 - 2) = 24.
    expect(offsets).toEqual({ B: -60, C: 24 });
  });

  it("returns negative offsets when a video would need to start before t=0", () => {
    const offsets = computeBatchSyncAtMoment({
      anchor: { memberId: "A", fps: 30, displayedFrame: 0, offsetFrames: 0 },
      others: [{ memberId: "B", fps: 30, displayedFrame: 90 }],
    });
    expect(offsets.B).toBe(-90);
  });

  it("returns empty object when the anchor has invalid fps", () => {
    const offsets = computeBatchSyncAtMoment({
      anchor: { memberId: "A", fps: 0, displayedFrame: 100, offsetFrames: 0 },
      others: [{ memberId: "B", fps: 30, displayedFrame: 100 }],
    });
    expect(offsets).toEqual({});
  });
});

describe("formatOffsetSeconds", () => {
  it("formats positive offsets with a + sign", () => {
    expect(formatOffsetSeconds(1500, 30)).toBe("+50.000s");
  });
  it("formats negative offsets with a - sign", () => {
    expect(formatOffsetSeconds(-30, 30)).toBe("-1.000s");
  });
  it("renders 0 with +", () => {
    expect(formatOffsetSeconds(0, 30)).toBe("+0.000s");
  });
});
