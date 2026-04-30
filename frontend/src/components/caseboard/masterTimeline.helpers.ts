/**
 * Pure helpers for the Case Board master timeline.
 *
 * Sectioning model. The Case Board is grouped into one section per sync
 * group plus one final "Standalone" section for the rest. Each section has
 * its own time scale: lanes within a section share a ruler, scaled to the
 * longest-extent member. This keeps a 24-second clip from rendering as a
 * 1-pixel sliver next to a 20-minute clip — the only honest comparisons are
 * inside a sync group, so that's the only place we cluster.
 */
import type { JobRead, SyncGroupRead, VideoRead } from "@/lib/types";
import type { Moment } from "@/lib/moments";

export interface Lane {
  video_id: string;
  filename: string;
  fps: number;
  duration_seconds: number;
  /** Master-timeline second at which this video's frame 0 lives. Always 0
   *  for standalone lanes; for sync-grouped lanes, derived from the member's
   *  offset_frames so positive offsets push the clip to the right. */
  master_offset_seconds: number;
  ready: boolean;
  ingest_progress: number;
}

export interface Section {
  /** Stable id for keying. Either `group:<id>` or the literal `standalone`. */
  id: string;
  kind: "sync-group" | "standalone";
  title: string;
  /** Max master-timeline second across the section's lanes — used as the
   *  shared ruler extent and as the divisor when projecting to pixels. */
  duration_seconds: number;
  lanes: Lane[];
}

export function buildSections(
  videos: VideoRead[],
  syncGroups: SyncGroupRead[],
  jobsByVideo: Map<string, JobRead[]>,
): Section[] {
  // Index group membership so we can assign each video to one section only.
  const memberByVideo = new Map<
    string,
    { group: SyncGroupRead; offset_frames: number }
  >();
  for (const g of syncGroups) {
    for (const m of g.members) {
      memberByVideo.set(m.video_id, { group: g, offset_frames: m.offset_frames });
    }
  }

  const grouped = new Map<string, Lane[]>(); // group_id → lanes
  const standalone: Lane[] = [];

  for (const v of videos) {
    const fps = v.fps ?? 30;
    const duration = v.duration_seconds ?? 0;
    const jobs = jobsByVideo.get(v.id) ?? [];
    const probeReady = jobs.some(
      (j) => j.kind === "probe" && j.status === "ready",
    );
    const ingest = ingestProgress(jobs);
    const member = memberByVideo.get(v.id);
    if (member) {
      const lane: Lane = {
        video_id: v.id,
        filename: v.original_filename,
        fps,
        duration_seconds: duration,
        master_offset_seconds: member.offset_frames / fps,
        ready: probeReady,
        ingest_progress: ingest,
      };
      const arr = grouped.get(member.group.id) ?? [];
      arr.push(lane);
      grouped.set(member.group.id, arr);
    } else {
      standalone.push({
        video_id: v.id,
        filename: v.original_filename,
        fps,
        duration_seconds: duration,
        master_offset_seconds: 0,
        ready: probeReady,
        ingest_progress: ingest,
      });
    }
  }

  // Sort lanes inside each group by offset, standalone lanes by filename.
  for (const arr of grouped.values()) {
    arr.sort((a, b) => a.master_offset_seconds - b.master_offset_seconds);
  }
  standalone.sort((a, b) => a.filename.localeCompare(b.filename));

  const sections: Section[] = [];
  for (const g of syncGroups) {
    const lanes = grouped.get(g.id) ?? [];
    if (lanes.length === 0) continue;
    sections.push({
      id: `group:${g.id}`,
      kind: "sync-group",
      title: g.name.trim() || `Sync group · ${lanes.length} cameras`,
      duration_seconds: lanes.reduce(
        (max, l) => Math.max(max, l.master_offset_seconds + l.duration_seconds),
        0,
      ),
      lanes,
    });
  }
  if (standalone.length > 0) {
    // Standalone lanes don't share a scale — each lane uses its own duration.
    // The section's duration_seconds field is unused for standalone rendering.
    sections.push({
      id: "standalone",
      kind: "standalone",
      title: "Standalone videos",
      duration_seconds: standalone.reduce(
        (max, l) => Math.max(max, l.duration_seconds),
        0,
      ),
      lanes: standalone,
    });
  }
  return sections;
}

export function ingestProgress(jobs: JobRead[]): number {
  if (jobs.length === 0) return 0;
  const ready = jobs.filter((j) => j.status === "ready").length;
  return ready / jobs.length;
}

export interface LaneMark {
  moment_id: string;
  start_seconds: number;
  end_seconds: number;
  /** Mean cosine similarity for this witness, higher = more confident. Drives mark opacity. */
  similarity: number;
}

/** Project moments onto a section's lanes. Each witness contributes one mark
 *  on its video's lane, positioned in *that lane's local coordinates*
 *  (sync-grouped lanes inherit the master offset). */
export function projectMomentsToSection(
  moments: Moment[],
  section: Section,
): Map<string, LaneMark[]> {
  const byVideo = new Map<string, Lane>();
  for (const l of section.lanes) byVideo.set(l.video_id, l);
  const out = new Map<string, LaneMark[]>();
  for (const moment of moments) {
    for (const w of moment.witnesses) {
      const lane = byVideo.get(w.video_id);
      if (!lane) continue;
      const arr = out.get(lane.video_id) ?? [];
      arr.push({
        moment_id: moment.id,
        start_seconds: w.start_seconds,
        end_seconds: w.end_seconds,
        similarity: w.mean_similarity,
      });
      out.set(lane.video_id, arr);
    }
  }
  return out;
}

/** secondsToPx with a duration. Returns 0 for invalid durations so callers
 *  don't have to guard. */
export function secondsToPx(
  seconds: number,
  duration: number,
  width: number,
): number {
  if (duration <= 0) return 0;
  return (seconds / duration) * width;
}

/** Pick a comfortable count of thumbs to tile across a lane width. The
 *  thumb image is loaded once via the shared sprite cache; this just decides
 *  how many crop windows to render.
 *
 *  `fps` is required because the returned `frame` is a *source* frame number
 *  on the lane's own video — using a fixed 30 here would mis-pick tiles for
 *  24 fps or 60 fps sources, in violation of CLAUDE.md's "frame is the
 *  source of truth" rule (the SpriteThumbnail's tile lookup divides this
 *  frame by the lane fps to find the second to display).
 */
export function thumbStops(
  laneDurationSeconds: number,
  laneOffsetSeconds: number,
  laneWidthPx: number,
  thumbWidthPx: number,
  fps: number,
): Array<{ frame: number; xPx: number }> {
  const count = Math.max(1, Math.floor(laneWidthPx / thumbWidthPx));
  const stops: Array<{ frame: number; xPx: number }> = [];
  // Keep the first thumb anchored at lane start; subsequent thumbs evenly
  // spaced. The last position is intentionally clamped one thumb short of
  // the right edge so the strip doesn't visually overflow.
  const usable = Math.max(0, laneWidthPx - thumbWidthPx);
  const safeFps = fps > 0 ? fps : 30;
  for (let i = 0; i < count; i++) {
    const t = count <= 1 ? 0 : i / (count - 1);
    const xPx = usable * t;
    const seconds =
      laneOffsetSeconds + (laneDurationSeconds * (xPx + thumbWidthPx / 2)) / laneWidthPx;
    stops.push({ frame: Math.max(0, Math.floor(seconds * safeFps)), xPx });
  }
  return stops;
}
