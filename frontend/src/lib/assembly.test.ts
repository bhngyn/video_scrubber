import { describe, expect, it } from "vitest";

import {
  nextOpenTrack,
  nextSequenceStartFrame,
  segmentsForMatchingScene,
} from "./assembly";
import type { Moment, MomentWitness } from "./moments";
import type { AssemblyRead, AssemblySegmentRead } from "./types";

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
    mean_distance: 4,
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
    mean_distance: 4,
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
