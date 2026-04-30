import { describe, expect, it } from "vitest";

import {
  draftCutName,
  nextOpenTrack,
  nextSequenceStartFrame,
  planDraftCutSegments,
  segmentsForMatchingScene,
} from "./assembly";
import type { Moment, MomentWitness } from "./moments";
import type {
  AssemblyRead,
  AssemblySegmentRead,
  MarkerRead,
} from "./types";

function witness(
  videoId: string,
  startFrame: number,
  endFrame: number,
  fps = 30,
): MomentWitness {
  return {
    video_id: videoId,
    start_frame: startFrame,
    end_frame: endFrame,
    start_seconds: startFrame / fps,
    end_seconds: endFrame / fps,
    mean_similarity: 0.92,
    band_count: 1,
  };
}

function moment(witnesses: MomentWitness[]): Moment {
  const longest = witnesses.reduce(
    (acc, w) => Math.max(acc, w.end_frame - w.start_frame),
    0,
  );
  return {
    id: "m1",
    witnesses,
    witness_count: witnesses.length,
    band_count: witnesses.length,
    mean_similarity: 0.92,
    longest_witness_frames: longest,
    representative_seconds: witnesses[0]?.start_seconds ?? 0,
  };
}

function segment(
  id: string,
  trackIndex: number,
  sequenceStartFrame: number,
  sourceIn: number,
  sourceOut: number,
): AssemblySegmentRead {
  return {
    id,
    assembly_id: "a1",
    video_id: "v0",
    source_in_frame: sourceIn,
    source_out_frame: sourceOut,
    track_index: trackIndex,
    sequence_start_frame: sequenceStartFrame,
    label: "",
    created_at: "2026-01-01T00:00:00Z",
  };
}

function assembly(segments: AssemblySegmentRead[]): AssemblyRead {
  return {
    id: "a1",
    incident_id: "inc-1",
    name: "Test cut",
    frame_rate: 30,
    ntsc: false,
    created_at: "2026-01-01T00:00:00Z",
    segments,
  };
}

describe("segmentsForMatchingScene", () => {
  it("returns one segment per witness, stacking onto fresh tracks of an empty assembly", () => {
    const m = moment([
      witness("cam-a", 100, 200),
      witness("cam-b", 500, 600),
      witness("cam-c", 900, 1000),
    ]);
    const a = assembly([]);

    const out = segmentsForMatchingScene(m, a);

    expect(out).toHaveLength(3);
    expect(out.map((s) => s.video_id)).toEqual(["cam-a", "cam-b", "cam-c"]);
    expect(out.map((s) => s.track_index)).toEqual([0, 1, 2]);
    expect(out.every((s) => s.sequence_start_frame === 0)).toBe(true);
    expect(out[0]).toMatchObject({ source_in_frame: 100, source_out_frame: 200 });
    expect(out[1]).toMatchObject({ source_in_frame: 500, source_out_frame: 600 });
    expect(out[2]).toMatchObject({ source_in_frame: 900, source_out_frame: 1000 });
  });

  it("stacks new witnesses above existing tracks", () => {
    const m = moment([witness("cam-a", 0, 60), witness("cam-b", 0, 60)]);
    // Assembly already uses tracks 0 and 2; max is 2 → next free is 3.
    const a = assembly([
      segment("s1", 0, 0, 0, 30),
      segment("s2", 2, 0, 0, 30),
    ]);

    const out = segmentsForMatchingScene(m, a);

    expect(out.map((s) => s.track_index)).toEqual([3, 4]);
  });

  it("places all witnesses at the same sequence_start_frame so the angles align at the cut", () => {
    const m = moment([
      witness("cam-a", 100, 250),
      witness("cam-b", 500, 700),
    ]);
    // Existing clip ends at sequence_start 0 + (90-30)=60. Next start = 60.
    const a = assembly([segment("s1", 0, 0, 30, 90)]);

    const out = segmentsForMatchingScene(m, a);

    expect(out).toHaveLength(2);
    expect(out[0].sequence_start_frame).toBe(60);
    expect(out[1].sequence_start_frame).toBe(60);
    // The witnesses' own source-frame ranges are preserved unchanged.
    expect(out[0].source_in_frame).toBe(100);
    expect(out[0].source_out_frame).toBe(250);
    expect(out[1].source_in_frame).toBe(500);
    expect(out[1].source_out_frame).toBe(700);
  });

  it("returns empty when the matching scene has no witnesses", () => {
    expect(segmentsForMatchingScene(moment([]), assembly([]))).toEqual([]);
  });
});

function marker(opts: {
  id: string;
  videoId: string;
  startFrame: number;
  endFrame: number | null;
  kind?: "point" | "segment";
  label?: string;
  fps?: number;
}): MarkerRead {
  const fps = opts.fps ?? 30;
  return {
    id: opts.id,
    video_id: opts.videoId,
    kind: opts.kind ?? "segment",
    start_frame: opts.startFrame,
    start_seconds: opts.startFrame / fps,
    end_frame: opts.endFrame,
    end_seconds: opts.endFrame == null ? null : opts.endFrame / fps,
    label: opts.label ?? "",
    description: "",
    category: "amber",
    color: "#ffb224",
    created_at: "2026-01-01T00:00:00Z",
    created_by: "",
  };
}

describe("planDraftCutSegments", () => {
  it("returns one segment per segment marker, on track 0, sequenced back-to-back from frame 0", () => {
    const out = planDraftCutSegments([
      marker({ id: "m1", videoId: "v-a", startFrame: 0, endFrame: 60 }),
      marker({ id: "m2", videoId: "v-a", startFrame: 100, endFrame: 130 }),
      marker({ id: "m3", videoId: "v-b", startFrame: 200, endFrame: 290 }),
    ]);

    expect(out.map((s) => s.video_id)).toEqual(["v-a", "v-a", "v-b"]);
    expect(out.every((s) => s.track_index === 0)).toBe(true);
    // 60 + 30 = 90 between v-a clips, then v-b starts at 90.
    expect(out.map((s) => s.sequence_start_frame)).toEqual([0, 60, 90]);
    expect(out.map((s) => s.source_in_frame)).toEqual([0, 100, 200]);
    expect(out.map((s) => s.source_out_frame)).toEqual([60, 130, 290]);
  });

  it("orders by (video_id, start_frame), grouping clips per video", () => {
    // Input intentionally interleaved across videos and out-of-order in time.
    const out = planDraftCutSegments([
      marker({ id: "b-late", videoId: "v-b", startFrame: 500, endFrame: 600 }),
      marker({ id: "a-late", videoId: "v-a", startFrame: 300, endFrame: 360 }),
      marker({ id: "b-early", videoId: "v-b", startFrame: 100, endFrame: 200 }),
      marker({ id: "a-early", videoId: "v-a", startFrame: 50, endFrame: 110 }),
    ]);

    // All v-a markers first (ascending start_frame), then all v-b markers.
    expect(out.map((s) => s.source_in_frame)).toEqual([50, 300, 100, 500]);
  });

  it("skips point markers and segment markers missing end_frame", () => {
    const out = planDraftCutSegments([
      marker({ id: "p1", videoId: "v-a", startFrame: 0, endFrame: null, kind: "point" }),
      marker({ id: "s1", videoId: "v-a", startFrame: 10, endFrame: 40 }),
      // Defensive: a "segment" with null end_frame shouldn't happen, but if
      // it slips through we must not propagate undefined into the payload.
      marker({ id: "s-bad", videoId: "v-a", startFrame: 50, endFrame: null }),
    ]);

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      source_in_frame: 10,
      source_out_frame: 40,
      sequence_start_frame: 0,
    });
  });

  it("propagates the marker label so the clip is recognisable in Compose", () => {
    const out = planDraftCutSegments([
      marker({
        id: "m1",
        videoId: "v-a",
        startFrame: 0,
        endFrame: 60,
        label: "subject enters frame",
      }),
    ]);

    expect(out[0].label).toBe("subject enters frame");
  });

  it("returns empty for an empty marker list", () => {
    expect(planDraftCutSegments([])).toEqual([]);
  });
});

describe("draftCutName", () => {
  it("formats with zero-padded local-time components", () => {
    // Use noon UTC to avoid TZ flips changing the date portion in CI.
    const fixed = new Date("2026-04-30T12:00:00Z");
    const name = draftCutName(fixed);
    // Date and time portions vary by runner TZ; assert just the prefix and
    // structural shape so the test is reproducible everywhere.
    expect(name.startsWith("Draft cut · ")).toBe(true);
    expect(name).toMatch(/^Draft cut · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});

describe("nextSequenceStartFrame / nextOpenTrack basics", () => {
  it("returns 0 / 0 for an empty assembly", () => {
    const a = assembly([]);
    expect(nextSequenceStartFrame(a)).toBe(0);
    expect(nextOpenTrack(a)).toBe(0);
  });

  it("uses the right edge of the rightmost clip", () => {
    const a = assembly([
      segment("s1", 0, 0, 0, 30), // ends at frame 30
      segment("s2", 1, 50, 100, 130), // ends at frame 50 + 30 = 80
    ]);
    expect(nextSequenceStartFrame(a)).toBe(80);
  });
});
