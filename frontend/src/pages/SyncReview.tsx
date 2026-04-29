/**
 * Multi-video sync review.
 *
 * The user explicitly noted these fixtures aren't suitable for sync testing —
 * they'll validate this feature later with purpose-built data. So this page is
 * intentionally minimal: it ships the *mechanics* (single shared playhead,
 * per-lane offset_frames, per-lane independent <video> elements) without the
 * picture-in-picture polish the plan describes.
 */
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, Pause, Play } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { TextInput } from "@/components/Field";
import { proxyUrl } from "@/timeline/assets";
import { api } from "@/lib/api";
import { useSyncGroup, useUpdateSyncMember } from "@/lib/queries";
import type { VideoRead } from "@/lib/types";
import { usePlayhead } from "@/store/playhead";
import { formatFrameLabel, formatTimecode, frameToTime } from "@/util/frames";

type Member = ReturnType<typeof useSyncGroup>["data"] extends infer R
  ? R extends { members: Array<infer M> }
    ? M
    : never
  : never;

export default function SyncReview() {
  const { id: incidentId = "", sgId = "" } = useParams<{ id: string; sgId: string }>();
  const { data: group } = useSyncGroup(sgId);
  const updateMember = useUpdateSyncMember(sgId);

  // Pre-fetch each member video's metadata.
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

  // Pick a master FPS for the shared playhead — the primary video's.
  const masterFps = videos[primaryIdx]?.fps ?? 30;
  const masterFrameCount = videos[primaryIdx]?.frame_count ?? null;

  // Bind master metadata to playhead store.
  useEffect(() => {
    if (!videos[primaryIdx]) return;
    usePlayhead.getState().setVideoMetadata({
      fps: masterFps,
      frameCount: masterFrameCount,
    });
  }, [primaryIdx, masterFps, masterFrameCount]);

  // Drive secondary videos from the playhead. We listen at human speed (rAF
  // is overkill here since seeking is fps-bounded anyway).
  useEffect(() => {
    if (!group) return;
    let raf = 0;
    const tick = () => {
      const ph = usePlayhead.getState();
      group.members.forEach((m, i) => {
        const v = videoRefs.current[i];
        if (!v) return;
        const vid = videos[i];
        if (!vid) return;
        if (i === primaryIdx) return; // primary drives itself
        const fps = vid.fps ?? masterFps;
        const targetSec = ph.seconds - m.offset_frames / fps;
        const tolerance = 1 / Math.max(1, fps);
        if (!ph.playing && Math.abs(v.currentTime - targetSec) > tolerance / 2) {
          v.currentTime = Math.max(0, targetSec);
        } else if (ph.playing && Math.abs(v.currentTime - targetSec) > tolerance) {
          v.currentTime = Math.max(0, targetSec);
        }
        // Mirror play state.
        if (ph.playing && v.paused) void v.play().catch(() => {});
        else if (!ph.playing && !v.paused) v.pause();
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [group, videos, primaryIdx, masterFps]);

  // Bind primary <video> events: drive the playhead from its frames.
  useEffect(() => {
    const v = videoRefs.current[primaryIdx];
    if (!v) return;
    const onTime = () => usePlayhead.getState().setSeconds(v.currentTime);
    const onPlay = () => usePlayhead.getState().setPlaying(true);
    const onPause = () => usePlayhead.getState().setPlaying(false);
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    return () => {
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
    };
  }, [primaryIdx, videos.length]);

  const playhead = usePlayhead();

  const playPause = () => {
    const v = videoRefs.current[primaryIdx];
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  };

  const offsetCommit = (m: Member, raw: string) => {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n)) {
      updateMember.mutate({ id: m.id, offset_frames: n });
    }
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

  return (
    <AppShell
      rightSlot={
        <Link
          to={`/incidents/${incidentId}`}
          className="text-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
        >
          <ChevronLeft size={12} /> back to incident
        </Link>
      }
    >
      <div className="border-b border-border px-3 py-1.5 bg-panel text-sm">
        <span className="font-medium">{group.name || "Untitled sync group"}</span>
        <span className="ml-2 text-xs text-ink-tertiary">
          {group.members.length} videos
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 p-2">
        {group.members.map((m, i) => {
          const vid = videos[i];
          const isPrimary = i === primaryIdx;
          return (
            <div
              key={m.id}
              className={
                "border bg-panel rounded overflow-hidden " +
                (isPrimary ? "border-accent" : "border-border")
              }
            >
              <div className="px-2 py-1 flex items-center gap-2 text-xs bg-card">
                <button
                  onClick={() => setPrimaryIdx(i)}
                  className={
                    "px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wider " +
                    (isPrimary
                      ? "bg-accent text-page"
                      : "bg-card border border-border text-ink-secondary hover:text-ink-primary")
                  }
                >
                  {isPrimary ? "primary" : "make primary"}
                </button>
                <span className="font-mono text-ink-secondary truncate flex-1" title={vid?.original_filename}>
                  {vid?.original_filename ?? m.video_id.slice(0, 8)}
                </span>
                <span className="text-ink-tertiary">offset</span>
                <OffsetField
                  initial={m.offset_frames}
                  onCommit={(v) => offsetCommit(m, v)}
                />
                <span className="text-ink-tertiary">f</span>
              </div>
              {vid && (
                <video
                  ref={(el) => {
                    videoRefs.current[i] = el;
                  }}
                  src={proxyUrl(incidentId, m.video_id)}
                  controls={false}
                  preload="auto"
                  muted={!isPrimary}
                  className="w-full bg-black aspect-video object-contain"
                />
              )}
            </div>
          );
        })}
      </div>

      <div className="border-t border-border bg-panel px-3 py-2 flex items-center gap-3">
        <Button size="sm" variant="primary" onClick={playPause}>
          {playhead.playing ? <Pause size={14} /> : <Play size={14} />}
        </Button>
        <div className="text-sm font-mono">
          <span className="text-ink-primary">{formatTimecode(playhead.seconds)}</span>
          <span className="text-ink-tertiary mx-2">/</span>
          <span className="text-accent">{formatFrameLabel(playhead.frame)}</span>
        </div>
        <div className="ml-auto text-xs text-ink-tertiary">
          Sync mechanics shipped; clap-point validation needs purpose-built test data.
        </div>
      </div>
    </AppShell>
  );

  void frameToTime; // keep import
}

function OffsetField({
  initial,
  onCommit,
}: {
  initial: number;
  onCommit: (raw: string) => void;
}) {
  const [v, setV] = useState(String(initial));
  useEffect(() => setV(String(initial)), [initial]);
  return (
    <TextInput
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => onCommit(v)}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
      className="font-mono text-xs w-20"
    />
  );
}
