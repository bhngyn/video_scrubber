/**
 * Activity-rail inspector for a selected video — used when the user clicks a
 * video lane title or marker-density indicator on the master timeline.
 *
 * Shows the source's metadata, ingest progress, and three actions: open in
 * Review, force-reencode the proxy (when applicable), and delete. Mirrors
 * the per-video info that today lives in the top bar of `VideoReview`, but
 * accessible without leaving the Case Board.
 */
import { Copy, Eye, Loader2, RotateCcw, Trash2, X } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Button } from "../Button";
import { DuplicateChip } from "../DuplicateChip";
import { SpriteThumbnail } from "../SpriteThumbnail";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import {
  useDeleteVideo,
  useIncidentAllMarkers,
  useIncidentVideos,
  useJobsByVideo,
  useRegenerateProxy,
} from "@/lib/queries";
import { JOB_KIND_LABELS, type JobKind, type JobRead } from "@/lib/types";
import { cn } from "@/lib/cn";

interface VideoInspectorProps {
  incidentId: string;
  videoId: string;
}

export function VideoInspector({ incidentId, videoId }: VideoInspectorProps) {
  const navigate = useNavigate();
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const jobsByVideo = useJobsByVideo([videoId]);
  const jobs = jobsByVideo.get(videoId) ?? [];
  const { data: allMarkers = [] } = useIncidentAllMarkers(incidentId);
  const regenerate = useRegenerateProxy(videoId);
  const del = useDeleteVideo(incidentId);

  const video = videos.find((v) => v.id === videoId);
  if (!video) {
    return (
      <div className="p-4 text-prose-sm text-ink-tertiary">Loading video…</div>
    );
  }
  const markerCount = allMarkers.filter((m) => m.video_id === videoId).length;
  const probeReady = jobs.some(
    (j) => j.kind === "probe" && j.status === "ready",
  );
  const proxyJob = jobs.find((j) => j.kind === "proxy");
  const proxyFailed = proxyJob?.status === "failed";

  const onDelete = async () => {
    if (
      !window.confirm(
        `Delete "${video.original_filename}"? Removes derived assets; original on disk is untouched.`,
      )
    )
      return;
    await del.mutateAsync(videoId);
    useCaseBoardSelection.getState().clearSelection();
  };

  return (
    <div className="flex flex-col gap-4 p-4">
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-prose-xs uppercase tracking-wider text-ink-tertiary">
            Video
          </div>
          <div className="mt-1 text-prose-lg text-ink-primary truncate">
            {video.original_filename}
          </div>
          <div className="mt-1">
            <DuplicateChip
              duplicateOfVideoId={video.duplicate_of_video_id}
              currentIncidentId={incidentId}
            />
          </div>
        </div>
        <button
          type="button"
          onClick={() => useCaseBoardSelection.getState().clearSelection()}
          aria-label="Close panel"
          className="text-ink-tertiary hover:text-ink-primary p-1 -m-1 shrink-0"
        >
          <X size={16} />
        </button>
      </header>

      <SpriteThumbnail
        incidentId={incidentId}
        videoId={videoId}
        fps={video.fps ?? 30}
        frame={Math.floor((video.fps ?? 30) * Math.min(2, (video.duration_seconds ?? 4) / 2))}
        width={320}
        className="ring-1 ring-border self-center"
      />

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-prose-xs">
        <Meta label="Duration" value={formatDuration(video.duration_seconds)} />
        <Meta label="Frames" value={video.frame_count?.toLocaleString() ?? "—"} />
        <Meta label="FPS" value={video.fps ? formatFps(video.fps) : "—"} />
        <Meta
          label="Resolution"
          value={video.width && video.height ? `${video.width}×${video.height}` : "—"}
        />
        <Meta label="Codec" value={video.codec ?? "—"} />
        <Meta label="Audio" value={video.audio_codec ?? "—"} />
        <Meta label="Markers" value={markerCount.toString()} />
        <Meta label="Hash" value={<HashChip hash={video.original_hash} />} mono />
      </dl>

      <JobsList jobs={jobs} />

      <div className="flex flex-col gap-2 pt-2">
        <Button
          variant="primary"
          aria-label="Open in Review"
          onClick={() => navigate(`/incidents/${incidentId}/videos/${videoId}`)}
        >
          <Eye size={14} />
          Open in Review
        </Button>
        <Button
          variant="secondary"
          onClick={() => regenerate.mutate({ force: true })}
          disabled={regenerate.isPending || !probeReady}
          aria-label="Re-encode proxy"
        >
          {regenerate.isPending ? (
            <Loader2 size={12} className="animate-spin" />
          ) : (
            <RotateCcw size={12} />
          )}
          {proxyFailed ? "Retry proxy encode" : "Re-encode proxy"}
        </Button>
        <Button
          variant="danger"
          onClick={onDelete}
          aria-label="Delete video"
          disabled={del.isPending}
        >
          {del.isPending ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
          Delete video
        </Button>
      </div>
    </div>
  );
}

function Meta({
  label,
  value,
  mono,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div>
      <dt className="text-[10px] uppercase tracking-wider text-ink-tertiary">
        {label}
      </dt>
      <dd
        className={cn(
          "text-ink-primary mt-0.5 font-tabular truncate",
          mono && "font-mono",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

function HashChip({ hash }: { hash: string | null }) {
  if (!hash) return <span className="text-ink-tertiary">none</span>;
  const short = `${hash.slice(0, 8)}…${hash.slice(-4)}`;
  return (
    <button
      type="button"
      onClick={() => navigator.clipboard.writeText(hash)}
      className="inline-flex items-center gap-1 text-ink-primary hover:text-accent transition-colors"
      title={`SHA-256\n${hash}\n(click to copy)`}
    >
      <Copy size={9} />
      {short}
    </button>
  );
}

function JobsList({ jobs }: { jobs: JobRead[] }) {
  if (jobs.length === 0) {
    return (
      <p className="text-prose-xs text-ink-tertiary">
        Waiting for the worker to pick up jobs.
      </p>
    );
  }
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-ink-tertiary mb-1.5">
        Pipeline
      </div>
      <ul className="grid grid-cols-2 gap-x-3 gap-y-1">
        {jobs.map((j) => (
          <li
            key={j.id}
            className="flex items-center gap-1.5 text-prose-xs"
            title={j.error ?? undefined}
          >
            <span
              className={cn(
                "w-1.5 h-1.5 rounded-full shrink-0",
                j.status === "ready" && "bg-status-ready",
                j.status === "processing" && "bg-status-processing animate-pulse",
                j.status === "pending" && "bg-status-pending",
                j.status === "failed" && "bg-status-failed",
              )}
            />
            <span className="text-ink-secondary truncate">
              {JOB_KIND_LABELS[j.kind as JobKind]}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function formatDuration(seconds: number | null): string {
  if (!seconds) return "—";
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m === 0) return `${s}s`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatFps(fps: number): string {
  return Math.abs(fps - Math.round(fps)) < 0.01
    ? String(Math.round(fps))
    : fps.toFixed(2);
}
