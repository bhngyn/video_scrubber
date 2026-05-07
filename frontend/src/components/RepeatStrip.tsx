/**
 * Quiet strip of repeated-segment instances for the current playhead, mounted
 * under the player on Mark mode alongside SceneMatchStrip.
 *
 * For each band that contains the current playhead frame on this video, the
 * "other instance" is surfaced as a clickable thumb. Cross-video instances
 * deep-link via ``?seek=&sourceVideo=&sourceFrame=`` so MarkMode's
 * "back to source" banner appears on landing. Self-video instances just
 * seek the current player. The strip auto-hides when no bands cover the
 * playhead, mirroring SceneMatchStrip's quiet-hide behaviour.
 *
 * Sourced from the same ``useIncidentRepeats`` query the Browse-tab panel
 * uses, so navigating from Browse → Mark feels instant.
 */
import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { Repeat } from "lucide-react";

import { useIncidentRepeats, useIncidentVideos } from "@/lib/queries";
import { usePlayhead } from "@/store/playhead";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { SpriteThumbnail } from "./SpriteThumbnail";
import { Tip } from "./Tooltip";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";
import type { RepeatedSegmentBand } from "@/lib/types";

interface RepeatStripProps {
  incidentId: string;
  videoId: string;
}

/** The "other instance" of a band when the playhead is inside one side. */
interface InstanceView {
  videoId: string;
  filename: string;
  frame: number;
  seconds: number;
  fps: number;
  distance: number;
  isSelf: boolean;
  /** When ``isSelf=false``, the source frame (this-video frame at the band's
   *  this-side start) we'll embed in the deep-link so the destination shows
   *  a "back to source" banner. */
  sourceFrame: number;
}

const THUMB_W = 88;
const MAX_THUMBS = 8;
/** Tolerance (in frames) for "is the playhead inside this band". The
 *  pHash sampler emits at scene boundaries + 10s floor, so a small
 *  cushion stops the strip from flickering at scrub speed. */
const PLAYHEAD_TOLERANCE_FRAMES = 30;

export function RepeatStrip({ incidentId, videoId }: RepeatStripProps) {
  const threshold = useCaseBoardSelection((s) => s.repeatsHammingThreshold);
  const minSegment = useCaseBoardSelection((s) => s.repeatsMinSegmentSeconds);
  const { data: repeats } = useIncidentRepeats(
    incidentId,
    threshold,
    minSegment,
  );
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const playhead = usePlayhead((s) => s.frame);
  const navigate = useNavigate();

  const instances = useMemo<InstanceView[]>(() => {
    if (!repeats) return [];
    const fpsByVideo = new Map(videos.map((v) => [v.id, v.fps ?? 30]));
    const filenameByVideo = new Map(
      videos.map((v) => [v.id, v.original_filename]),
    );
    const out: InstanceView[] = [];
    for (const group of repeats.groups) {
      const aMatchesUs = group.video_a_id === videoId;
      const bMatchesUs = group.video_b_id === videoId;
      if (!aMatchesUs && !bMatchesUs) continue;
      for (const band of group.bands) {
        const onA =
          aMatchesUs && playheadInside(playhead, band.a_start_frame, band.a_end_frame);
        const onB =
          bMatchesUs && playheadInside(playhead, band.b_start_frame, band.b_end_frame);
        if (!onA && !onB) continue;
        // The "other side" — for self-bands, B if we're on A and vice-versa;
        // for cross-bands, the opposite video.
        const otherVideoId = onA ? group.video_b_id : group.video_a_id;
        const otherFrame = onA ? band.b_start_frame : band.a_start_frame;
        const otherSeconds = onA ? band.b_start_seconds : band.a_start_seconds;
        const sourceFrame = onA ? band.a_start_frame : band.b_start_frame;
        out.push({
          videoId: otherVideoId,
          filename: filenameByVideo.get(otherVideoId) ?? "video",
          frame: otherFrame,
          seconds: otherSeconds,
          fps: fpsByVideo.get(otherVideoId) ?? 30,
          distance: band.distance,
          isSelf: group.is_self,
          sourceFrame,
        });
      }
    }
    // Tightest match first, then earliest occurrence.
    out.sort((a, b) => a.distance - b.distance || a.seconds - b.seconds);
    return out.slice(0, MAX_THUMBS);
  }, [repeats, videos, videoId, playhead]);

  if (instances.length === 0) return null;

  const onClick = (m: InstanceView) => {
    const params = new URLSearchParams();
    params.set("seek", String(m.frame));
    if (!m.isSelf) {
      params.set("sourceVideo", videoId);
      params.set("sourceFrame", String(m.sourceFrame));
    }
    navigate(
      `/incidents/${incidentId}/videos/${m.videoId}?${params.toString()}`,
    );
  };

  return (
    <div className="border-t border-border bg-panel/60 px-3 py-2">
      <div className="flex items-center gap-2 mb-1.5 text-[10px] uppercase tracking-wider text-ink-tertiary">
        <Repeat size={10} />
        <span>Repeats · {instances.length}</span>
        <span className="text-ink-tertiary/70 normal-case tracking-normal">
          · click to jump to other instance
        </span>
      </div>
      <div className="flex gap-2 overflow-x-auto">
        {instances.map((m, idx) => (
          <Tip
            key={`${m.videoId}:${m.frame}:${idx}`}
            label={
              <span className="block max-w-[200px]">
                <span className="block truncate">
                  {m.isSelf ? "Same video, later" : m.filename}
                </span>
                <span className="block text-ink-tertiary font-tabular">
                  {formatTimecode(m.seconds)} · Hamming {m.distance}
                </span>
              </span>
            }
            side="top"
          >
            <button
              type="button"
              onClick={() => onClick(m)}
              className={cn(
                "relative shrink-0 rounded-sm overflow-hidden",
                "ring-1 ring-border hover:ring-accent transition-colors",
                "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
              )}
              style={{ width: THUMB_W }}
            >
              <SpriteThumbnail
                incidentId={incidentId}
                videoId={m.videoId}
                fps={m.fps}
                frame={m.frame}
                width={THUMB_W}
              />
              <DistancePip
                distance={m.distance}
                className="absolute top-1 right-1"
              />
            </button>
          </Tip>
        ))}
      </div>
    </div>
  );
}

function playheadInside(
  playhead: number,
  start: RepeatedSegmentBand["a_start_frame"],
  end: RepeatedSegmentBand["a_end_frame"],
): boolean {
  return (
    playhead >= start - PLAYHEAD_TOLERANCE_FRAMES &&
    playhead <= end + PLAYHEAD_TOLERANCE_FRAMES
  );
}

function DistancePip({
  distance,
  className,
}: {
  distance: number;
  className?: string;
}) {
  const tight = distance <= 4;
  const mid = distance <= 8;
  return (
    <span
      className={cn(
        "block w-2 h-2 rounded-full border",
        tight && "bg-accent border-accent",
        !tight && mid && "bg-accent/40 border-accent/70",
        !tight && !mid && "bg-transparent border-ink-tertiary",
        className,
      )}
      title={`Hamming distance ${distance}`}
    />
  );
}
