import { describe, it, expect } from "vitest";
import {
  clampFrame,
  formatFrameLabel,
  formatTimecode,
  frameToTime,
  makeFrameTime,
  timeToFrame,
} from "./frames";

describe("timeToFrame", () => {
  it("zero second is frame 0", () => {
    expect(timeToFrame(0, 30)).toBe(0);
  });

  it("rounds to integer frame, never up", () => {
    expect(timeToFrame(0.999 / 30, 30)).toBe(0);
    expect(timeToFrame(1.0 / 30, 30)).toBe(1);
    expect(timeToFrame(1.5 / 30, 30)).toBe(1); // fractional frame counts as the
    // earlier whole frame
  });

  it("matches each test fixture's frame rate exactly", () => {
    // Four fixture rates: 25 PAL, 23.976 NTSC film, 29.97 NTSC drop, 30 nominal.
    expect(timeToFrame(10, 25)).toBe(250);
    expect(timeToFrame(10, 23981 / 1000)).toBe(239);
    expect(timeToFrame(10, 30000 / 1001)).toBe(299);
    expect(timeToFrame(10, 30)).toBe(300);
  });

  it("survives the floating-point boundary nudge", () => {
    // 1/30 is not exactly representable in IEEE-754; without the +1e-6 nudge,
    // timeToFrame(frameToTime(N, fps), fps) can return N-1.
    const fps = 30;
    for (let i = 0; i < 10_000; i++) {
      expect(timeToFrame(frameToTime(i, fps), fps)).toBe(i);
    }
  });

  it("handles non-positive fps gracefully", () => {
    expect(timeToFrame(1, 0)).toBe(0);
    expect(timeToFrame(1, -10)).toBe(0);
  });
});

describe("frameToTime", () => {
  it("inverse of timeToFrame on integer frames", () => {
    expect(frameToTime(0, 30)).toBe(0);
    expect(frameToTime(60, 30)).toBe(2);
    expect(frameToTime(60, 23981 / 1000)).toBeCloseTo(60 * 1000 / 23981, 9);
  });
});

describe("clampFrame", () => {
  it("respects [0, frameCount-1]", () => {
    expect(clampFrame(-5, 100)).toBe(0);
    expect(clampFrame(50, 100)).toBe(50);
    expect(clampFrame(99, 100)).toBe(99);
    expect(clampFrame(100, 100)).toBe(99);
    expect(clampFrame(1000, null)).toBe(1000); // unbounded when frameCount unknown
  });
});

describe("formatTimecode", () => {
  it("formats HH:MM:SS.mmm", () => {
    expect(formatTimecode(0)).toBe("00:00:00.000");
    expect(formatTimecode(1.234)).toBe("00:00:01.234");
    expect(formatTimecode(3661.5)).toBe("01:01:01.500");
  });
  it("clamps negatives to zero", () => {
    expect(formatTimecode(-5)).toBe("00:00:00.000");
  });
});

describe("formatFrameLabel", () => {
  it("prefixes with f and floors", () => {
    expect(formatFrameLabel(0)).toBe("f0");
    expect(formatFrameLabel(43580)).toBe("f43580");
    expect(formatFrameLabel(43580.7)).toBe("f43580");
  });
});

describe("makeFrameTime", () => {
  it("frame wins on conflict", () => {
    expect(makeFrameTime({ frame: 30, seconds: 0, fps: 30 })).toEqual({
      frame: 30,
      seconds: 1,
    });
  });
  it("derives frame from seconds when frame missing", () => {
    expect(makeFrameTime({ seconds: 2, fps: 25 })).toEqual({
      frame: 50,
      seconds: 2,
    });
  });
});
