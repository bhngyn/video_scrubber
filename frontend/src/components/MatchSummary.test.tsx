/**
 * Pure-logic tests for MatchSummary helpers. The component itself is mostly
 * canvas painting + cache subscriptions, which is exercised end-to-end by
 * the smoke flow; these tests pin the math.
 */
import { describe, expect, it } from "vitest";

import { assignLanes } from "./MatchSummary";

interface MinBand {
  thisStartSeconds: number;
  thisEndSeconds: number;
}

function band(startS: number, endS: number): MinBand {
  return { thisStartSeconds: startS, thisEndSeconds: endS };
}

describe("assignLanes", () => {
  it("places non-overlapping bands all in lane 0", () => {
    const bands = [band(0, 2), band(5, 7), band(10, 12)];
    const { laneOf, laneCount } = assignLanes(bands as never);
    expect(laneOf).toEqual([0, 0, 0]);
    expect(laneCount).toBe(1);
  });

  it("stacks fully-overlapping bands into separate lanes", () => {
    const bands = [band(0, 10), band(0, 10), band(0, 10)];
    const { laneOf, laneCount } = assignLanes(bands as never);
    expect(laneOf).toEqual([0, 1, 2]);
    expect(laneCount).toBe(3);
  });

  it("reuses lane 0 once an earlier band has ended", () => {
    const bands = [band(0, 3), band(2, 5), band(4, 7)];
    const { laneOf, laneCount } = assignLanes(bands as never);
    // band 0: lane 0 (ends @3)
    // band 1: starts @2 < 3, can't fit in lane 0 → lane 1 (ends @5)
    // band 2: starts @4 ≥ 3 (lane 0 free) → lane 0
    expect(laneOf).toEqual([0, 1, 0]);
    expect(laneCount).toBe(2);
  });

  it("returns laneCount=1 for empty input", () => {
    const out = assignLanes([] as never);
    expect(out.laneOf).toEqual([]);
    expect(out.laneCount).toBe(1);
  });
});
