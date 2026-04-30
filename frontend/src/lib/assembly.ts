/**
 * Pure helpers for placing new clips into an assembly. Both `MomentInspector`
 * and `MarkerInspector` need the same answer to "where on the timeline, and
 * on which track, should this new clip land?" — keeping the math here so the
 * two callsites can't drift (we already shipped one off-by-one bug from the
 * duplication).
 */
import type { AssemblyRead } from "./types";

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
