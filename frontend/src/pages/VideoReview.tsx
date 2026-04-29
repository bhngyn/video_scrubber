import { useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { ChevronLeft, Copy } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Player } from "@/player/Player";
import { Timeline } from "@/timeline/Timeline";
import { MarkersPanel } from "@/components/MarkersPanel";
import { MarkerEditPanel } from "@/components/MarkerEditPanel";
import {
  useCreateMarker,
  useDeleteMarker,
  useIncident,
  useJobsLive,
  useMarkers,
  useVideoJobs,
} from "@/lib/queries";
import { api } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";
import { usePlayhead } from "@/store/playhead";
import { useMarkerSelection } from "@/store/markers";
import {
  DEFAULT_MARKER_CATEGORY,
  DEFAULT_MARKER_COLOR,
  type VideoRead,
} from "@/lib/types";
import { frameToTime } from "@/util/frames";

export default function VideoReview() {
  const { id: incidentId = "", videoId = "" } = useParams<{
    id: string;
    videoId: string;
  }>();

  const { data: incident } = useIncident(incidentId);
  const { data: video } = useQuery({
    queryKey: ["video", videoId],
    queryFn: () => api.get<VideoRead>(`/api/videos/${videoId}`),
    enabled: Boolean(videoId),
  });

  useJobsLive(videoId);
  const { data: jobs = [] } = useVideoJobs(videoId, { pollMs: 5000 });
  const { data: markers = [] } = useMarkers(videoId);

  const createMarker = useCreateMarker(videoId);
  const deleteMarker = useDeleteMarker(videoId);

  // Bind probe metadata to the playhead store as soon as it's known.
  useEffect(() => {
    if (!video?.fps) return;
    usePlayhead.getState().setVideoMetadata({
      fps: video.fps,
      frameCount: video.frame_count ?? null,
    });
  }, [video?.id, video?.fps, video?.frame_count]);

  // ---- Marker keyboard shortcuts (M / I / O / Enter / Delete / Esc) ----
  useEffect(() => {
    if (!video?.fps) return;
    const fps = video.fps;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;

      switch (e.key) {
        case "m":
        case "M": {
          e.preventDefault();
          const ph = usePlayhead.getState();
          createMarker.mutate(
            {
              kind: "point",
              start_frame: ph.frame,
              start_seconds: ph.seconds,
              label: "",
              category: DEFAULT_MARKER_CATEGORY,
              color: DEFAULT_MARKER_COLOR,
            },
            {
              onSuccess: (m) => useMarkerSelection.getState().setSelected(m.id),
            }
          );
          return;
        }
        case "i":
        case "I": {
          e.preventDefault();
          const ph = usePlayhead.getState();
          useMarkerSelection.getState().setPendingIn(ph.frame, ph.seconds);
          return;
        }
        case "o":
        case "O": {
          e.preventDefault();
          const sel = useMarkerSelection.getState();
          if (sel.pendingInFrame == null) return;
          const ph = usePlayhead.getState();
          const startFrame = Math.min(sel.pendingInFrame, ph.frame);
          const endFrame = Math.max(sel.pendingInFrame, ph.frame);
          createMarker.mutate(
            {
              kind: "segment",
              start_frame: startFrame,
              start_seconds: frameToTime(startFrame, fps),
              end_frame: endFrame,
              end_seconds: frameToTime(endFrame, fps),
              label: "",
              category: DEFAULT_MARKER_CATEGORY,
              color: DEFAULT_MARKER_COLOR,
            },
            {
              onSuccess: (m) => useMarkerSelection.getState().setSelected(m.id),
            }
          );
          useMarkerSelection.getState().clearPendingIn();
          return;
        }
        case "Escape":
          if (useMarkerSelection.getState().pendingInFrame != null) {
            e.preventDefault();
            useMarkerSelection.getState().clearPendingIn();
          } else if (useMarkerSelection.getState().selectedId != null) {
            e.preventDefault();
            useMarkerSelection.getState().setSelected(null);
          }
          return;
        case "Delete":
        case "Backspace": {
          const id = useMarkerSelection.getState().selectedId;
          if (!id) return;
          e.preventDefault();
          deleteMarker.mutate(id, {
            onSuccess: () => useMarkerSelection.getState().setSelected(null),
          });
          return;
        }
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [video?.fps, createMarker, deleteMarker]);

  if (!incident || !video) {
    return (
      <AppShell>
        <div className="max-w-7xl mx-auto px-6 py-8 text-sm text-ink-tertiary">
          Loading…
        </div>
      </AppShell>
    );
  }

  const proxyReady = jobs.some((j) => j.kind === "proxy" && j.status === "ready");
  const probeReady = jobs.some((j) => j.kind === "probe" && j.status === "ready");

  return (
    <AppShell
      rightSlot={
        <Link
          to={`/incidents/${incident.id}`}
          className="text-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
        >
          <ChevronLeft size={12} /> back to incident
        </Link>
      }
    >
      {/* Top bar */}
      <div className="border-b border-border px-3 py-1.5 bg-panel flex items-center gap-3 text-xs">
        <span className="text-ink-tertiary">{incident.case_number || "—"}</span>
        <span className="text-ink-tertiary">/</span>
        <span className="font-medium" title={video.original_filename}>
          {truncate(video.original_filename, 64)}
        </span>
        <span className="text-ink-tertiary">·</span>
        <HashBadge hash={video.original_hash} />
        <span className="text-ink-tertiary">·</span>
        <span className="font-mono text-ink-secondary">
          {video.fps ? formatFps(video.fps) + " fps" : "—"}
        </span>
        <span className="text-ink-tertiary">·</span>
        <span className="font-mono text-ink-secondary">
          {video.width && video.height ? `${video.width}×${video.height}` : "—"}
        </span>
        <span className="text-ink-tertiary">·</span>
        <span className="font-mono text-ink-secondary">{video.codec ?? "—"}</span>
      </div>

      <div className="flex-1 flex">
        <MarkersPanel markers={markers} />

        <div className="flex-1 flex flex-col min-w-0">
          {!probeReady && (
            <div className="m-3 p-4 border border-border rounded bg-panel text-sm text-ink-secondary">
              Waiting for probe…
            </div>
          )}

          {probeReady && !proxyReady && (
            <div className="m-3 p-4 border border-border rounded bg-panel text-sm text-ink-secondary">
              Generating proxy… playback will be available once it's ready.
            </div>
          )}

          {proxyReady && (
            <>
              <Player
                incidentId={incident.id}
                videoId={video.id}
                fps={video.fps ?? 30}
                duration={video.duration_seconds}
              />
              <Timeline
                incidentId={incident.id}
                videoId={video.id}
                fps={video.fps ?? 30}
                frameCount={video.frame_count}
                duration={video.duration_seconds}
                markers={markers}
              />
            </>
          )}
        </div>

        <MarkerEditPanel videoId={video.id} fps={video.fps ?? 30} markers={markers} />
      </div>
    </AppShell>
  );
}

function HashBadge({ hash }: { hash: string | null }) {
  if (!hash) return <span className="text-ink-tertiary font-mono">no hash</span>;
  const short = `${hash.slice(0, 8)}…${hash.slice(-4)}`;
  return (
    <button
      onClick={() => navigator.clipboard.writeText(hash)}
      title={`SHA-256\n${hash}\n(click to copy)`}
      className="font-mono text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
    >
      <Copy size={10} />
      {short}
    </button>
  );
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

function formatFps(fps: number): string {
  if (Math.abs(fps - Math.round(fps)) < 0.001) return String(Math.round(fps));
  return fps.toFixed(3).replace(/\.?0+$/, "");
}
