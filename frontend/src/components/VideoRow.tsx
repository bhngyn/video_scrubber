import { useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronRight, ExternalLink, RotateCw, Trash2 } from "lucide-react";

import { IngestStrip, IngestSummary } from "@/components/IngestStrip";
import { MarkerSummary } from "@/components/MarkerSummary";
import { MatchSummary } from "@/components/MatchSummary";
import { Button } from "@/components/Button";
import { DuplicateChip } from "@/components/DuplicateChip";
import { Modal } from "@/components/Modal";
import { useDeleteVideo, useRestartVideoIngest, useVideoJobs } from "@/lib/queries";
import { truncate } from "@/lib/format";
import type { VideoRead } from "@/lib/types";

interface VideoRowProps {
  video: VideoRead;
  incidentId: string;
}

export function VideoRow({ video, incidentId }: VideoRowProps) {
  // SSE for this incident is opened once at the IngestPanel level (one stream
  // per incident, not per video — browsers cap concurrent EventSources at ~6
  // per origin). The slow poll here is a safety net for missed events.
  const { data: jobs = [] } = useVideoJobs(video.id, { pollMs: 5000 });
  const del = useDeleteVideo(incidentId);
  const restartIngest = useRestartVideoIngest(video.id);
  const [expanded, setExpanded] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const probeReady = jobs.some((j) => j.kind === "probe" && j.status === "ready");
  const failed = jobs.find((j) => j.status === "failed");
  // Non-ready rows the backend will reset on a restart. Just for the tooltip
  // count — restart-ingest also creates any missing rows server-side.
  const nonReady = jobs.filter((j) => j.status !== "ready");
  const dimensions = video.width && video.height ? `${video.width}×${video.height}` : null;
  const fpsLabel = video.fps ? `${formatFps(video.fps)} fps` : null;
  const durationLabel = video.duration_seconds ? formatDuration(video.duration_seconds) : null;

  return (
    <div className="border border-border rounded-md bg-panel overflow-hidden">
      <div className="flex items-start gap-3 p-3">
        <button
          onClick={() => setExpanded((e) => !e)}
          className="text-ink-tertiary hover:text-ink-secondary mt-0.5"
          title={expanded ? "Collapse" : "Expand details"}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>

        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span
              className="font-medium truncate max-w-[600px] inline-block"
              title={video.original_filename}
            >
              {truncate(video.original_filename, 80)}
            </span>
            <DuplicateChip
              duplicateOfVideoId={video.duplicate_of_video_id}
              currentIncidentId={incidentId}
            />
            {failed ? (
              <span className="text-xs text-status-failed">{failed.kind} failed</span>
            ) : probeReady ? (
              <span className="text-xs text-ink-tertiary font-mono">
                {[durationLabel, dimensions, fpsLabel, video.codec]
                  .filter(Boolean)
                  .join("  ·  ")}
              </span>
            ) : (
              <span className="text-xs text-ink-tertiary">probing…</span>
            )}
          </div>

          <div className="mt-2">
            <IngestStrip jobs={jobs} />
          </div>

          {probeReady && (
            <div className="mt-2">
              <MarkerSummary
                incidentId={incidentId}
                videoId={video.id}
                frameCount={video.frame_count}
              />
            </div>
          )}

          {probeReady && (
            <div className="mt-2">
              <MatchSummary
                incidentId={incidentId}
                videoId={video.id}
                durationSeconds={video.duration_seconds}
              />
            </div>
          )}

          {expanded && (
            <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-xs font-mono">
              <dt className="text-ink-tertiary">id</dt>
              <dd className="text-ink-secondary truncate">{video.id}</dd>
              <dt className="text-ink-tertiary">hash</dt>
              <dd className="text-ink-secondary truncate" title={video.original_hash ?? ""}>
                {video.original_hash
                  ? `${video.original_hash.slice(0, 10)}…${video.original_hash.slice(-6)}`
                  : "—"}
              </dd>
              <dt className="text-ink-tertiary">r_frame_rate</dt>
              <dd className="text-ink-secondary">{video.r_frame_rate ?? "—"}</dd>
              <dt className="text-ink-tertiary">avg_frame_rate</dt>
              <dd className="text-ink-secondary">{video.avg_frame_rate ?? "—"}</dd>
              <dt className="text-ink-tertiary">frames</dt>
              <dd className="text-ink-secondary">{video.frame_count ?? "—"}</dd>
              <dt className="text-ink-tertiary">audio</dt>
              <dd className="text-ink-secondary">{video.audio_codec ?? "—"}</dd>
              <dt className="text-ink-tertiary">path</dt>
              <dd className="text-ink-secondary truncate col-span-1" title={video.original_path}>
                {video.original_path}
              </dd>
            </dl>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs">
            <IngestSummary jobs={jobs} />
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={restartIngest.isPending}
            onClick={() => restartIngest.mutate()}
            title={
              nonReady.length === 0
                ? "Restart ingest (rebuilds any missing job rows)"
                : `Restart ingest — resets ${nonReady.length} non-ready job(s) and adds any that are missing`
            }
          >
            <RotateCw
              size={12}
              className={restartIngest.isPending ? "animate-spin" : ""}
            />
            <span className="ml-1 text-xs">Restart</span>
          </Button>
          <Link
            to={`/incidents/${incidentId}/videos/${video.id}`}
            className={
              probeReady
                ? "text-xs inline-flex items-center gap-1 text-accent hover:text-accent-dim"
                : "text-xs inline-flex items-center gap-1 text-ink-tertiary pointer-events-none"
            }
            aria-disabled={!probeReady}
            title={probeReady ? "Open video review" : "Available once probe completes"}
          >
            <ExternalLink size={12} />
            Open
          </Link>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setConfirmingDelete(true)}
            title="Delete this video"
          >
            <Trash2 size={12} />
          </Button>
        </div>
      </div>

      {failed && (
        <div className="border-t border-status-failed/30 bg-status-failed/5 px-3 py-2 text-xs">
          <div className="flex items-baseline gap-2">
            <span className="text-status-failed font-medium">{failed.kind} failed</span>
            <span className="text-ink-tertiary font-mono">job #{failed.id}</span>
          </div>
          {failed.error && (
            <pre className="mt-1 text-status-failed whitespace-pre-wrap font-mono">
              {failed.error}
            </pre>
          )}
        </div>
      )}

      <Modal
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title="Delete this video?"
        description="Removes the video record, jobs, and derived assets. The original file on disk is also removed."
      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={() => setConfirmingDelete(false)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={del.isPending}
            onClick={async () => {
              await del.mutateAsync(video.id);
              setConfirmingDelete(false);
            }}
          >
            {del.isPending ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatFps(fps: number): string {
  if (Math.abs(fps - Math.round(fps)) < 0.001) {
    return String(Math.round(fps));
  }
  return fps.toFixed(3).replace(/\.?0+$/, "");
}
