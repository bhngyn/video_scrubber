/**
 * Multi-video sync review.
 *
 * Compact layout: a single live-video preview row fills the upper half of the
 * viewport (one tile per source, all driven by the shared playhead with their
 * per-member offset_frames). The multi-lane sync timeline sits below for
 * alignment editing (drag, snap, marker click, ←/→ nudge, REF pin).
 */
import { useRef, useState, useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Layers, Pause, Play } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { LivePreviewRow } from "@/components/sync/LivePreviewRow";
import { MultiLaneSyncTimeline } from "@/components/sync/MultiLaneSyncTimeline";
import { api } from "@/lib/api";
import { useAssemblies, useSyncGroup } from "@/lib/queries";
import type { VideoRead } from "@/lib/types";
import { usePlayhead } from "@/store/playhead";
import { formatFrameLabel, formatTimecode } from "@/util/frames";

export default function SyncReview() {
  const { id: incidentId = "", sgId = "" } = useParams<{ id: string; sgId: string }>();
  const { data: group } = useSyncGroup(sgId);
  const { data: assemblies = [] } = useAssemblies(incidentId);

  const memberVideos = useQuery({
    queryKey: ["sync", sgId, "videos"],
    enabled: Boolean(group),
    queryFn: async () => {
      if (!group) return [];
      return Promise.all(
        group.members.map((m) => api.get<VideoRead>(`/api/videos/${m.video_id}`))
      );
    },
  });
  const videos: VideoRead[] = memberVideos.data ?? [];

  const [primaryIdx, setPrimaryIdx] = useState(0);
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);

  const masterFps = videos[primaryIdx]?.fps ?? 30;
  const masterFrameCount = videos[primaryIdx]?.frame_count ?? null;

  useEffect(() => {
    if (!videos[primaryIdx]) return;
    usePlayhead.getState().setVideoMetadata({
      fps: masterFps,
      frameCount: masterFrameCount,
    });
  }, [primaryIdx, masterFps, masterFrameCount]);

  const playhead = usePlayhead();
  const playPause = () => {
    if (!group) return;
    const primary = videoRefs.current[primaryIdx];
    if (!primary) return;
    const willPlay = primary.paused;
    // Resync each secondary to its target time before commanding play/pause so
    // the user sees instant, in-sync action — don't wait for the RAF tick to
    // catch up.
    group.members.forEach((m, i) => {
      const v = videoRefs.current[i];
      if (!v) return;
      if (i !== primaryIdx) {
        const fps = videos[i]?.fps ?? masterFps;
        const targetSec = primary.currentTime - m.offset_frames / fps;
        v.currentTime = Math.max(0, targetSec);
      }
      if (willPlay) void v.play().catch(() => {});
      else v.pause();
    });
  };

  if (!group) {
    return (
      <AppShell>
        <div className="max-w-7xl mx-auto px-6 py-8 text-sm text-ink-tertiary">
          Loading…
        </div>
      </AppShell>
    );
  }

  // Forward navigation: once alignment is locked, the next stop in the
  // workflow is composing an assembly with these clips. If at least one
  // assembly already exists for the incident, jump straight to the most
  // recent; otherwise the link goes to the incident's assemblies modal.
  const forwardAssembly = assemblies[0];
  const forwardHref = forwardAssembly
    ? `/incidents/${incidentId}/assemblies/${forwardAssembly.id}`
    : `/incidents/${incidentId}`;

  return (
    <AppShell
      rightSlot={
        <div className="flex items-center gap-3">
          <Link
            to={`/incidents/${incidentId}`}
            className="text-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
          >
            <ChevronLeft size={12} /> back to incident
          </Link>
          <Link
            to={forwardHref}
            className="text-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
          >
            <Layers size={12} />
            {forwardAssembly ? "Open in assembly" : "Pick an assembly"}
            <ChevronRight size={12} />
          </Link>
        </div>
      }
    >
      <div className="flex flex-col flex-1 min-h-0">
        {/* Compact toolbar: group name + transport + TC. Replaces the old
            group-name row, ALIGNMENT instructions row, and footer. */}
        <div className="h-9 shrink-0 border-b border-border bg-panel px-3 flex items-center gap-3 text-sm">
          <span className="font-medium truncate">
            {group.name || "Untitled sync group"}
          </span>
          <span className="text-xs text-ink-tertiary shrink-0">
            {group.members.length} videos
          </span>
          <Button size="sm" variant="primary" onClick={playPause} className="ml-2">
            {playhead.playing ? <Pause size={14} /> : <Play size={14} />}
          </Button>
          <div className="text-xs font-mono shrink-0">
            <span className="text-ink-primary">{formatTimecode(playhead.seconds)}</span>
            <span className="text-ink-tertiary mx-1.5">/</span>
            <span className="text-accent">{formatFrameLabel(playhead.frame)}</span>
          </div>
          <span
            className="ml-auto text-[11px] text-ink-tertiary truncate"
            title="Click a marker on two lanes to snap. Drag a lane to nudge. ←/→ to nudge by one frame."
          >
            Drag lanes to nudge · ←/→ one frame · click two markers to snap
          </span>
        </div>

        {/* Live previews fill the available height between toolbar and timeline. */}
        {videos.length > 0 && (
          <LivePreviewRow
            group={group}
            videos={videos}
            primaryIdx={primaryIdx}
            setPrimaryIdx={setPrimaryIdx}
            videoRefs={videoRefs}
          />
        )}

        {/* Visual alignment editor */}
        {videos.length > 0 && (
          <MultiLaneSyncTimeline
            group={group}
            videos={videos}
            primaryMemberId={group.members[primaryIdx]?.id ?? null}
          />
        )}
      </div>
    </AppShell>
  );
}
