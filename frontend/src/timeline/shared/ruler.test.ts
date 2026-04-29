import { describe, it, expect } from "vitest";
import { pickNiceInterval, formatTickLabel } from "./ruler";

describe("pickNiceInterval", () => {
  it("returns the smallest candidate >= input", () => {
    expect(pickNiceInterval(0.005)).toBeCloseTo(1 / 60, 5);
    expect(pickNiceInterval(0.02)).toBeCloseTo(1 / 30, 5);
    expect(pickNiceInterval(0.05)).toBeCloseTo(1 / 10, 5);
    expect(pickNiceInterval(0.4)).toBe(0.5);
    expect(pickNiceInterval(0.7)).toBe(1);
    expect(pickNiceInterval(1.5)).toBe(2);
    expect(pickNiceInterval(3)).toBe(5);
    expect(pickNiceInterval(11)).toBe(15);
    expect(pickNiceInterval(45)).toBe(60);
    expect(pickNiceInterval(700)).toBe(1800);
  });

  it("returns 1 second for non-positive input", () => {
    expect(pickNiceInterval(0)).toBe(1);
    expect(pickNiceInterval(-1)).toBe(1);
  });

  it("returns the largest candidate (1hr) for very large input", () => {
    expect(pickNiceInterval(7200)).toBe(3600);
    expect(pickNiceInterval(1e9)).toBe(3600);
  });
});

describe("formatTickLabel", () => {
  it("uses decimal seconds for sub-second intervals", () => {
    expect(formatTickLabel(0.5, 0.5)).toBe("0.5s");
    expect(formatTickLabel(1.7, 0.5)).toBe("1.7s");
    // intervalSec < 0.1 means two decimals.
    expect(formatTickLabel(0.05, 0.05)).toBe("0.05s");
  });

  it("uses MM:SS for whole-second intervals under an hour", () => {
    expect(formatTickLabel(0, 1)).toBe("00:00");
    expect(formatTickLabel(45, 1)).toBe("00:45");
    expect(formatTickLabel(125, 1)).toBe("02:05");
    expect(formatTickLabel(3599, 1)).toBe("59:59");
  });

  it("uses HH:MM:SS at and beyond 1 hour", () => {
    expect(formatTickLabel(3600, 60)).toBe("01:00:00");
    expect(formatTickLabel(3725, 60)).toBe("01:02:05");
    expect(formatTickLabel(7322, 60)).toBe("02:02:02");
  });
});
