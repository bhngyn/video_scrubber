import * as Tooltip from "@radix-ui/react-tooltip";
import { cn } from "@/lib/cn";
import {
  JOB_KINDS_DISPLAY_ORDER,
  JOB_KIND_LABELS,
  type JobKind,
  type JobRead,
  type JobStatus,
} from "@/lib/types";

interface IngestStripProps {
  jobs: JobRead[];
  className?: string;
}

const STATUS_BG: Record<JobStatus, string> = {
  pending: "bg-status-pending/40",
  processing: "bg-status-processing animate-pulse",
  ready: "bg-status-ready",
  failed: "bg-status-failed",
};

/**
 * Progress strip with one segment per JobKind in canonical order.
 * Hover to see kind + status + error.
 */
export function IngestStrip({ jobs, className }: IngestStripProps) {
  // index by kind (jobs may not include every kind yet — e.g. M3 only enqueues hash + probe)
  const byKind = new Map<JobKind, JobRead>();
  for (const j of jobs) byKind.set(j.kind, j);

  return (
    <Tooltip.Provider delayDuration={200}>
      <div className={cn("flex h-1.5 gap-px rounded overflow-hidden", className)}>
        {JOB_KINDS_DISPLAY_ORDER.map((kind) => {
          const job = byKind.get(kind);
          const status = job?.status ?? ("pending" as JobStatus);
          const present = Boolean(job);
          return (
            <Tooltip.Root key={kind}>
              <Tooltip.Trigger asChild>
                <div
                  className={cn(
                    "flex-1 transition-colors",
                    present ? STATUS_BG[status] : "bg-status-pending/20"
                  )}
                />
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  side="top"
                  className="bg-card border border-border rounded px-2 py-1 text-xs shadow-[var(--shadow-popover)] z-20"
                >
                  <div className="font-medium">{JOB_KIND_LABELS[kind]}</div>
                  <div className="text-ink-secondary">
                    {present
                      ? job!.status === "processing"
                        ? `${job!.stage ?? "processing"} — ${job!.progress}%${
                            job!.eta_seconds != null
                              ? ` · ~${formatEta(job!.eta_seconds)}`
                              : ""
                          }`
                        : job!.status
                      : "not yet enqueued"}
                  </div>
                  {job?.progress_detail && (
                    <div className="text-ink-tertiary font-tabular mt-0.5">
                      {job.progress_detail}
                    </div>
                  )}
                  {job?.error && (
                    <div className="text-status-failed mt-1 max-w-xs whitespace-pre-wrap">
                      {job.error}
                    </div>
                  )}
                  <Tooltip.Arrow className="fill-border" />
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          );
        })}
      </div>
    </Tooltip.Provider>
  );
}

/** Aggregate readiness pill: "Ready" / "Ingesting N/M" / "Failed". */
export function IngestSummary({ jobs }: { jobs: JobRead[] }) {
  const total = JOB_KINDS_DISPLAY_ORDER.length;
  const readyCount = jobs.filter((j) => j.status === "ready").length;
  const failed = jobs.find((j) => j.status === "failed");
  if (failed) {
    return <span className="text-status-failed">Failed</span>;
  }
  if (jobs.length === 0) {
    return <span className="text-ink-tertiary">Queued…</span>;
  }
  if (readyCount === total) {
    return <span className="text-status-ready">Ready</span>;
  }
  return (
    <span className="text-ink-secondary font-mono">
      Ingesting {readyCount}/{total}
    </span>
  );
}

/**
 * Render an ETA in seconds as the most natural-feeling unit. Tracks the
 * UI's "honest about long jobs" convention: don't pretend to be precise
 * past the granularity that makes sense.
 */
export function formatEta(seconds: number): string {
  if (seconds <= 0) return "done";
  if (seconds < 60) return `${seconds}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (remM === 0) return `${h}h`;
  return `${h}h ${remM}m`;
}
