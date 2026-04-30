/**
 * Pure helpers for placing new clips into an assembly. Both `MomentInspector`
 * and `MarkerInspector` need the same answer to "where on the timeline, and
 * on which track, should this new clip land?" — keeping the math here so the
 * two callsites can't drift (we already shipped one off-by-one bug from the
 * duplication).
 */
import type { Moment } from "./moments";
import type { AssemblyRead, AssemblySegmentCreate } from "./types";

/** First sequence frame past every existing clip's right edge. Lands new
 *  clips after the assembly's current content rather than overlapping. */
export function nextSequenceStartFrame(assembly: AssemblyRead): number {
  let end = 0;
  for (const s of assembly.segments) {
    const e = s.sequence_start_frame + (s.source_out_frame - s.source_in_frame);
    if (e > end) end = e;
  }
  return end;
}

/** Track index above the highest used track. For an empty assembly, returns
 *  0 (the first track). For an assembly whose highest track is 2, returns 3. */
export function nextOpenTrack(assembly: AssemblyRead): number {
  let max = -1;
  for (const s of assembly.segments) {
    if (s.track_index > max) max = s.track_index;
  }
  return max + 1;
}

/**
 * Build the assembly-segment payloads that "Send matching scene to assembly"
 * needs to POST: one segment per scene witness, each on its own track,
 * sharing a single sequence start frame so all the angles line up at the
 * same point in the cut.
 *
 * Pure — no React, no API. The component just iterates the result and calls
 * `useAddAssemblySegment` for each entry. Pulled out so the witness→segment
 * mapping can be tested without rendering the inspector.
 */
export function segmentsForMatchingScene(
  moment: Moment,
  assembly: AssemblyRead,
): AssemblySegmentCreate[] {
  const sequenceStartFrame = nextSequenceStartFrame(assembly);
  const trackBase = nextOpenTrack(assembly);
  return moment.witnesses.map((w, i) => ({
    video_id: w.video_id,
    source_in_frame: w.start_frame,
    source_out_frame: w.end_frame,
    track_index: trackBase + i,
    sequence_start_frame: sequenceStartFrame,
  }));
}
