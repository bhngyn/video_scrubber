/**
 * Pure helpers for placing new clips into an assembly. Both `MomentInspector`
 * and `MarkerInspector` need the same answer to "where on the timeline, and
 * on which track, should this new clip land?" — keeping the math here so the
 * two callsites can't drift (we already shipped one off-by-one bug from the
 * duplication).
 */
import type { QueryClient } from "@tanstack/react-query";

import { api } from "./api";
import type { Moment } from "./moments";
import type {
  AssemblyRead,
  AssemblySegmentCreate,
  AssemblySegmentRead,
  MarkerRead,
} from "./types";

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

/**
 * Plan the segment payloads for a "draft cut from all my segment markers"
 * one-click flow. Pure — no API calls, no React. Caller is responsible for
 * filtering to segment markers (`kind === "segment"`).
 *
 * Ordering: stable by source video, then by `start_frame`. Investigators
 * usually mark per-video, so grouping by video reads as "play this camera's
 * marked moments, then the next camera's." The investigator can drag clips
 * around inside Compose if they want a different order.
 *
 * Placement: every clip on track 0, sequenced back-to-back starting at
 * frame 0. This produces a flat first-pass cut that's immediately viewable
 * and easy to refine, rather than an empty assembly the investigator has to
 * populate themselves.
 */
export function planDraftCutSegments(
  markers: MarkerRead[],
): AssemblySegmentCreate[] {
  const segments = markers
    .filter((m) => m.kind === "segment" && m.end_frame != null)
    .slice()
    .sort((a, b) => {
      if (a.video_id !== b.video_id) return a.video_id < b.video_id ? -1 : 1;
      return a.start_frame - b.start_frame;
    });
  let cursor = 0;
  return segments.map((m) => {
    const sourceIn = m.start_frame;
    const sourceOut = m.end_frame as number;
    const duration = Math.max(0, sourceOut - sourceIn);
    const placed: AssemblySegmentCreate = {
      video_id: m.video_id,
      source_in_frame: sourceIn,
      source_out_frame: sourceOut,
      track_index: 0,
      sequence_start_frame: cursor,
      label: m.label || undefined,
    };
    cursor += duration;
    return placed;
  });
}

/** Local-time draft cut name like "Draft cut · 2026-04-30 14:32".
 *  Pulled out so tests can pass an explicit Date for reproducibility. */
export function draftCutName(now: Date = new Date()): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  return `Draft cut · ${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

/**
 * One-click "draft a cut from these segment markers." Creates a new assembly,
 * then POSTs every segment from `planDraftCutSegments(markers)` against it.
 * Invalidates the assemblies-list cache and seeds the new assembly's cache.
 *
 * Returns the new assembly's id so the caller can navigate to its Compose
 * page. Throws if the markers list contains no segment markers (caller
 * should guard with the same filter the UI uses).
 */
export async function draftCutFromMarkers(
  qc: QueryClient,
  incidentId: string,
  markers: MarkerRead[],
  now: Date = new Date(),
): Promise<string> {
  const segments = planDraftCutSegments(markers);
  if (segments.length === 0) {
    throw new Error("No segment markers to draft a cut from.");
  }
  const created = await api.post<AssemblyRead>(
    `/api/incidents/${incidentId}/assemblies`,
    { name: draftCutName(now) },
  );
  // Sequential — same-track segments mustn't overlap, and the backend
  // validates that on each POST. Doing them in parallel risks a 409 race.
  for (const seg of segments) {
    await api.post<AssemblySegmentRead>(
      `/api/assemblies/${created.id}/segments`,
      seg,
    );
  }
  qc.invalidateQueries({ queryKey: ["incident", incidentId, "assemblies"] });
  qc.invalidateQueries({ queryKey: ["assembly", created.id] });
  return created.id;
}

/**
 * Create a fresh assembly seeded with one segment marker as its first clip.
 * Used by the MarkerInspector "Create assembly with this segment" path and
 * by the ComposeIndex single-marker quick-start.
 */
export async function createAssemblyAndAddMarker(
  qc: QueryClient,
  incidentId: string,
  marker: MarkerRead,
): Promise<string> {
  if (marker.kind !== "segment" || marker.end_frame == null) {
    throw new Error("Only segment markers can seed a new assembly.");
  }
  const name = marker.label?.trim() || "Untitled cut";
  const created = await api.post<AssemblyRead>(
    `/api/incidents/${incidentId}/assemblies`,
    { name },
  );
  await api.post<AssemblySegmentRead>(
    `/api/assemblies/${created.id}/segments/from-marker`,
    {
      marker_id: marker.id,
      track_index: 0,
      sequence_start_frame: 0,
      label: marker.label || undefined,
    },
  );
  qc.invalidateQueries({ queryKey: ["incident", incidentId, "assemblies"] });
  qc.invalidateQueries({ queryKey: ["assembly", created.id] });
  return created.id;
}
