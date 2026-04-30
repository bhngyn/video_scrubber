import { describe, expect, it } from "vitest";

import {
  computeMoments,
  isAutoSyncCandidate,
  syncOffsetsForMoment,
} from "./moments";
import type { IncidentSceneMatches } from "./types";

function payload(
  groups: Array<{
    a: string;
    b: string;
    pairs: Array<{ a: [number, number]; b: [number, number]; d: number }>;
  }>,
  fps = 30,
): IncidentSceneMatches {
  return {
    incident_id: "inc-1",
    threshold: 10,
    total_pairs: groups.reduce((n, g) => n + g.pairs.length, 0),
    groups: groups.map((g) => ({
      video_a_id: g.a,
      video_b_id: g.b,
      pairs: g.pairs.map((p) => ({
        a_start_frame: p.a[0],
        a_end_frame: p.a[1],
        a_start_seconds: p.a[0] / fps,
        a_end_seconds: p.a[1] / fps,
        b_start_frame: p.b[0],
        b_end_frame: p.b[1],
        b_start_seconds: p.b[0] / fps,
        b_end_seconds: p.b[1] / fps,
        distance: p.d,
      })),
    })),
  };
}

describe("computeMoments", () => {
  it("returns no moments for an empty payload", () => {
    expect(computeMoments(payload([]))).toEqual([]);
  });

  it("creates one moment per pair when bands don't share videos", () => {
    const m = computeMoments(
      payload([
        { a: "v1", b: "v2", pairs: [{ a: [10, 20], b: [50, 60], d: 4 }] },
        { a: "v3", b: "v4", pairs: [{ a: [100, 110], b: [500, 510], d: 5 }] },
      ]),
    );
    expect(m.length).toBe(2);
    expect(m.every((x) => x.witness_count === 2)).toBe(true);
  });

  it("merges bands transitively when they share a video", () => {
    // v1[100..130] is witnessed alongside v2[80..100] and v3[200..220].
    // The two pairs both touch v1 and overlap, so a single moment should
    // contain v1, v2, v3 as three witnesses.
    const m = computeMoments(
      payload([
        { a: "v1", b: "v2", pairs: [{ a: [100, 120], b: [80, 100], d: 4 }] },
        { a: "v1", b: "v3", pairs: [{ a: [110, 130], b: [200, 220], d: 6 }] },
      ]),
    );
    expect(m.length).toBe(1);
    expect(m[0].witness_count).toBe(3);
    const ids = m[0].witnesses.map((w) => w.video_id).sort();
    expect(ids).toEqual(["v1", "v2", "v3"]);

    const v1 = m[0].witnesses.find((w) => w.video_id === "v1")!;
    expect(v1.start_frame).toBe(100);
    expect(v1.end_frame).toBe(130);
    expect(v1.band_count).toBe(2);
  });

  it("does not merge non-overlapping bands on the same video", () => {
    const m = computeMoments(
      payload([
        { a: "v1", b: "v2", pairs: [{ a: [100, 110], b: [10, 20], d: 4 }] },
        { a: "v1", b: "v3", pairs: [{ a: [5000, 5020], b: [200, 220], d: 5 }] },
      ]),
    );
    expect(m.length).toBe(2);
  });

  it("sorts moments by witness count desc then mean distance asc", () => {
    const m = computeMoments(
      payload([
        // 2-witness moment, distance 8.
        { a: "v9", b: "v10", pairs: [{ a: [0, 10], b: [200, 210], d: 8 }] },
        // 3-witness moment, distance 4 — should sort first.
        { a: "v1", b: "v2", pairs: [{ a: [100, 120], b: [80, 100], d: 4 }] },
        { a: "v1", b: "v3", pairs: [{ a: [110, 130], b: [200, 220], d: 4 }] },
      ]),
    );
    expect(m[0].witness_count).toBe(3);
    expect(m[1].witness_count).toBe(2);
  });

  it("merges bands within MERGE_GAP_FRAMES on the same video", () => {
    // v1[100..120] from pair A, v1[140..160] from pair B — gap is 20 frames,
    // under the 30-frame threshold, so the moment should unify.
    const m = computeMoments(
      payload([
        { a: "v1", b: "v2", pairs: [{ a: [100, 120], b: [10, 30], d: 4 }] },
        { a: "v1", b: "v3", pairs: [{ a: [140, 160], b: [50, 70], d: 5 }] },
      ]),
    );
    expect(m.length).toBe(1);
    const v1 = m[0].witnesses.find((w) => w.video_id === "v1")!;
    expect(v1.start_frame).toBe(100);
    expect(v1.end_frame).toBe(160);
  });

  it("computes mean distance across the moment", () => {
    const m = computeMoments(
      payload([
        { a: "v1", b: "v2", pairs: [{ a: [100, 120], b: [80, 100], d: 4 }] },
        { a: "v1", b: "v3", pairs: [{ a: [110, 130], b: [200, 220], d: 8 }] },
      ]),
    );
    expect(m[0].mean_distance).toBe(6);
  });

  it("computes a stable id given the same input", () => {
    const a = computeMoments(
      payload([{ a: "v1", b: "v2", pairs: [{ a: [10, 20], b: [50, 60], d: 4 }] }]),
    );
    const b = computeMoments(
      payload([{ a: "v1", b: "v2", pairs: [{ a: [10, 20], b: [50, 60], d: 4 }] }]),
    );
    expect(a[0].id).toBe(b[0].id);
  });
});

describe("isAutoSyncCandidate", () => {
  it("rejects single-witness moments", () => {
    const moment = computeMoments(
      payload([{ a: "v1", b: "v2", pairs: [{ a: [0, 30], b: [0, 30], d: 0 }] }]),
    )[0];
    moment.witnesses = [moment.witnesses[0]];
    moment.witness_count = 1;
    const fps = new Map([["v1", 30]]);
    expect(isAutoSyncCandidate(moment, fps)).toBe(false);
  });

  it("rejects high-distance moments even when witnesses align", () => {
    const moment = computeMoments(
      payload([{ a: "v1", b: "v2", pairs: [{ a: [0, 300], b: [0, 300], d: 12 }] }]),
    )[0];
    const fps = new Map([
      ["v1", 30],
      ["v2", 30],
    ]);
    expect(isAutoSyncCandidate(moment, fps)).toBe(false);
  });

  it("accepts a tight, multi-witness, ≥3-second moment", () => {
    const moment = computeMoments(
      payload([
        // 30 fps, 90-frame band = 3.0 seconds, distance 4 (≤ 6 default cap).
        { a: "v1", b: "v2", pairs: [{ a: [0, 90], b: [0, 90], d: 4 }] },
      ]),
    )[0];
    const fps = new Map([
      ["v1", 30],
      ["v2", 30],
    ]);
    expect(isAutoSyncCandidate(moment, fps)).toBe(true);
  });
});

describe("syncOffsetsForMoment", () => {
  it("gives the reference witness offset 0", () => {
    const moment = computeMoments(
      payload([{ a: "v1", b: "v2", pairs: [{ a: [0, 30], b: [60, 90], d: 0 }] }]),
    )[0];
    const offsets = syncOffsetsForMoment(
      moment,
      new Map([
        ["v1", 30],
        ["v2", 30],
      ]),
    );
    const v1 = offsets.find((o) => o.video_id === "v1")!;
    expect(v1.offset_frames).toBe(0);
  });

  it("offsets a witness so the moment aligns to the reference start", () => {
    // v1's moment starts at frame 0 (= second 0). v2's moment starts at frame
    // 60 (= second 2). To align them on a 30 fps master timeline, v2 should
    // start 60 frames *earlier* on the master. Offset = -60.
    const moment = computeMoments(
      payload([{ a: "v1", b: "v2", pairs: [{ a: [0, 30], b: [60, 90], d: 0 }] }]),
    )[0];
    const offsets = syncOffsetsForMoment(
      moment,
      new Map([
        ["v1", 30],
        ["v2", 30],
      ]),
    );
    const v2 = offsets.find((o) => o.video_id === "v2")!;
    expect(v2.offset_frames).toBe(-60);
  });
});
