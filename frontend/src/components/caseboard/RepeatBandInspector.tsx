/**
 * Activity-rail inspector for a selected repeat band.
 *
 * Renders side-by-side previews of the two ranges (A: earlier, B: later or
 * cross-video occurrence) and offers "Jump to" buttons that hand off to
 * Mark mode. Cross-video jumps embed the
 * ``?seek=&sourceVideo=&sourceFrame=`` deep-link MarkMode already uses for
 * the "back to source" banner, so the investigator can hop between sides
 * without losing context.
 */
import { useNavigate } from "react-router-dom";
import { ArrowRight, Play, Repeat } from "lucide-react";

import { Button } from "../Button";
import { SpriteThumbnail } from "../SpriteThumbnail";
import { useIncidentVideos } from "@/lib/queries";
import { formatTimecode } from "@/util/frames";
import type {
  RepeatedSegmentBand,
  RepeatedSegmentGroup,
  VideoRead,
} from "@/lib/types";

interface RepeatBandInspectorProps {
  incidentId: string;
  group: RepeatedSegmentGroup;
  band: RepeatedSegmentBand;
}

export function RepeatBandInspector({
  incidentId,
  group,
  band,
}: RepeatBandInspectorProps) {
  const navigate = useNavigate();
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const videoById = new Map<string, VideoRead>(videos.map((v) => [v.id, v]));
  const a = videoById.get(group.video_a_id);
  const b = videoById.get(group.video_b_id);

  const aDur = band.a_end_seconds - band.a_start_seconds;
  const bDur = band.b_end_seconds - band.b_start_seconds;

  // Cross-video jumps deep-link with a source pointer so MarkMode's
  // "back to source" banner appears; self jumps just seek.
  const jumpToA = () => {
    const params = new URLSearchParams();
    params.set("seek", String(band.a_start_frame));
    if (!group.is_self) {
      params.set("sourceVideo", group.video_b_id);
      params.set("sourceFrame", String(band.b_start_frame));
    }
    navigate(
      `/incidents/${incidentId}/videos/${group.video_a_id}?${params.toString()}`,
    );
  };
  const jumpToB = () => {
    const params = new URLSearchParams();
    params.set("seek", String(band.b_start_frame));
    if (!group.is_self) {
      params.set("sourceVideo", group.video_a_id);
      params.set("sourceFrame", String(band.a_start_frame));
    }
    navigate(
      `/incidents/${incidentId}/videos/${group.video_b_id}?${params.toString()}`,
    );
  };

  return (
    <div className="flex flex-col gap-3 p-3">
      <header className="flex items-center gap-2 text-prose-sm text-ink-primary">
        <Repeat size={14} className="text-accent" />
        <span>Repeated segment</span>
        <span className="ml-auto text-prose-xs text-ink-tertiary font-tabular">
          Hamming {band.distance}
        </span>
      </header>

      <div className="text-prose-xs text-ink-tertiary">
        {group.is_self
          ? "This range loops back later in the same video."
          : "This range appears in two different videos."}
      </div>

      <Side
        incidentId={incidentId}
        label="A · earlier"
        video={a}
        frame={band.a_start_frame}
        startSeconds={band.a_start_seconds}
        endSeconds={band.a_end_seconds}
        durSeconds={aDur}
        onJump={jumpToA}
      />

      <div className="flex items-center justify-center text-ink-tertiary">
        <ArrowRight size={14} />
      </div>

      <Side
        incidentId={incidentId}
        label={group.is_self ? "B · later" : "B · other clip"}
        video={b}
        frame={band.b_start_frame}
        startSeconds={band.b_start_seconds}
        endSeconds={band.b_end_seconds}
        durSeconds={bDur}
        onJump={jumpToB}
      />
    </div>
  );
}

function Side({
  incidentId,
  label,
  video,
  frame,
  startSeconds,
  endSeconds,
  durSeconds,
  onJump,
}: {
  incidentId: string;
  label: string;
  video: VideoRead | undefined;
  frame: number;
  startSeconds: number;
  endSeconds: number;
  durSeconds: number;
  onJump: () => void;
}) {
  return (
    <div className="rounded-md border border-border bg-card overflow-hidden">
      <div className="px-3 py-2 text-prose-xs uppercase tracking-wider text-ink-tertiary border-b border-border">
        {label}
      </div>
      <div className="p-3 flex flex-col gap-2">
        <SpriteThumbnail
          incidentId={incidentId}
          videoId={video?.id ?? ""}
          fps={video?.fps ?? 30}
          frame={frame}
          width={320}
          className="ring-1 ring-border"
        />
        <div className="text-prose-sm text-ink-primary truncate">
          {video?.original_filename ?? "video"}
        </div>
        <div className="text-prose-xs text-ink-tertiary font-tabular flex items-center gap-2">
          <span>{formatTimecode(startSeconds)}</span>
          <span>–</span>
          <span>{formatTimecode(endSeconds)}</span>
          <span className="ml-auto">{formatDuration(durSeconds)}</span>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={onJump}
          className="self-end"
        >
          <Play size={12} />
          Jump to {label.split(" ")[0]}
        </Button>
      </div>
    </div>
  );
}

function formatDuration(seconds: number): string {
  if (seconds < 1) return "<1s";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
}
