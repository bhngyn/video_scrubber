/**
 * App-wide queue indicator. Lives in the AppShell header; visible from
 * every page so the user always has a "yes the system is busy" signal,
 * even when the per-incident ingest panel is offscreen.
 *
 * The badge color encodes urgency at a glance:
 *   - green:  idle (no processing or pending jobs)
 *   - blue:   running (≥1 processing job)
 *   - red:    has at least one failed job (sticky until cleared)
 *
 * Click opens a Popover with the top-N currently-running jobs — kind,
 * filename, incident, stage, ETA. This is the load-bearing piece of the
 * "is it slow or is it broken?" reassurance: when something heavy lands
 * (vision, transcription, audio sync), the user can confirm in one
 * click that work is in flight.
 */
import * as Popover from "@radix-ui/react-popover";
import { Loader2 } from "lucide-react";
import { Link } from "react-router-dom";

import { JOB_KIND_LABELS } from "@/lib/types";
import { formatEta } from "@/components/IngestStrip";
import { useJobsSummary } from "@/lib/queries";
import { truncate } from "@/lib/format";
import { cn } from "@/lib/cn";

export function QueueBadge() {
  const { data } = useJobsSummary();
  if (!data) {
    return (
      <span className="text-xs text-ink-tertiary inline-flex items-center gap-1.5 font-tabular">
        <span className="w-2 h-2 rounded-full bg-status-pending/40" />
        queue
      </span>
    );
  }

  // Defensive: treat malformed payloads (missing fields, wrong shape from a
  // mocked fetch in tests) as "idle" instead of crashing the badge — and
  // therefore the entire AppShell render tree.
  const counts = data.counts ?? {};
  const processing = counts.processing ?? 0;
  const pending = counts.pending ?? 0;
  const failed = counts.failed ?? 0;
  const top = Array.isArray(data.top_running) ? data.top_running : [];

  const tone =
    failed > 0
      ? "failed"
      : processing > 0
        ? "processing"
        : "idle";

  const dotClass =
    tone === "failed"
      ? "bg-status-failed"
      : tone === "processing"
        ? "bg-status-processing animate-pulse"
        : "bg-status-ready";

  const summary =
    tone === "idle"
      ? "Queue idle"
      : `${processing} running${pending > 0 ? ` · ${pending} queued` : ""}${
          failed > 0 ? ` · ${failed} failed` : ""
        }`;

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs font-tabular",
            "text-ink-secondary hover:text-ink-primary hover:bg-card transition-colors",
          )}
          aria-label={`Job queue — ${summary}`}
        >
          <span className={cn("w-2 h-2 rounded-full", dotClass)} />
          {tone === "idle" ? (
            <span className="text-ink-tertiary">idle</span>
          ) : (
            <span>
              {processing}
              {pending > 0 ? ` · ${pending}` : ""}
              {failed > 0 ? ` · ${failed}!` : ""}
            </span>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="end"
          sideOffset={6}
          className="z-50 w-[420px] max-w-[calc(100vw-2rem)] rounded-md border border-border bg-card p-3 shadow-[var(--shadow-popover)]"
        >
          <div className="flex items-baseline justify-between mb-2">
            <h2 className="text-prose-sm font-medium">Job queue</h2>
            <span className="text-prose-xs text-ink-tertiary font-tabular">
              {summary}
            </span>
          </div>
          {top.length === 0 ? (
            <p className="text-prose-xs text-ink-tertiary">
              {pending > 0
                ? "Waiting for the worker to pick up the next job."
                : "Nothing running. Drop in a video to get started."}
            </p>
          ) : (
            <ul className="space-y-2">
              {top.map((j) => (
                <li
                  key={j.id}
                  className="flex items-start gap-2 text-prose-xs"
                >
                  <Loader2
                    size={12}
                    className="text-status-processing animate-spin mt-0.5 shrink-0"
                    aria-hidden
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline gap-1.5">
                      <span className="font-medium">
                        {JOB_KIND_LABELS[j.kind]}
                      </span>
                      <Link
                        to={`/incidents/${j.incident_id}/videos/${j.video_id}`}
                        className="text-ink-secondary hover:text-accent truncate"
                        title={`${j.original_filename} (${j.incident_name})`}
                      >
                        {truncate(j.original_filename, 40)}
                      </Link>
                    </div>
                    <div className="text-ink-tertiary font-tabular">
                      {j.progress}%
                      {j.stage ? ` · ${j.stage}` : ""}
                      {j.progress_detail ? ` · ${j.progress_detail}` : ""}
                      {j.eta_seconds != null
                        ? ` · ~${formatEta(j.eta_seconds)}`
                        : ""}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <Popover.Arrow className="fill-card" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
