/**
 * Persistent banner showing per-job-kind backfill progress.
 *
 * Renders only when there's actual outstanding work (pending +
 * processing > 0 for at least one tracked kind). Mounted app-level under
 * the AppShell header so the user always knows "the system is busy
 * crunching X data" — addresses the "is it slow or is it broken"
 * question for heavy ingest tiers (vision today; transcription later
 * if/when audio features ship).
 *
 * Click-to-dismiss is per-kind, per-session. We don't persist the
 * dismissal across reloads — once a heavy backfill is in progress, the
 * user will want to know about it after every page change.
 */
import { useState } from "react";
import { Loader2, X } from "lucide-react";

import { JOB_KIND_LABELS, type BackfillKindStatus } from "@/lib/types";
import { formatEta } from "@/components/IngestStrip";
import { useBackfillStatus } from "@/lib/queries";
import { cn } from "@/lib/cn";

export function BackfillBanner() {
  const { data } = useBackfillStatus();
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  if (!data) return null;

  // Defensive: in jsdom tests with a generic-mock fetch the payload may
  // be the wrong shape entirely; treat anything non-array as "no work" so
  // we never crash the AppShell tree.
  const kinds = Array.isArray(data.kinds) ? data.kinds : [];
  const active = kinds.filter(
    (k) =>
      !dismissed.has(k.kind) &&
      k.eligible > 0 &&
      (k.processing > 0 || k.pending > 0) &&
      k.completed < k.eligible,
  );

  if (active.length === 0) return null;

  return (
    <div className="border-b border-border bg-amber-500/10">
      {active.map((k) => (
        <BackfillRow
          key={k.kind}
          status={k}
          onDismiss={() =>
            setDismissed((prev) => {
              const next = new Set(prev);
              next.add(k.kind);
              return next;
            })
          }
        />
      ))}
    </div>
  );
}

function BackfillRow({
  status,
  onDismiss,
}: {
  status: BackfillKindStatus;
  onDismiss: () => void;
}) {
  const total = status.eligible;
  const done = status.completed;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const remaining = total - done;
  const label = JOB_KIND_LABELS[status.kind] ?? status.kind;

  return (
    <div className="px-4 py-1.5 flex items-center gap-3 text-prose-xs">
      <Loader2
        size={12}
        className="text-amber-700 dark:text-amber-300 animate-spin shrink-0"
        aria-hidden
      />
      <span className="text-ink-secondary">
        <span className="font-medium">{label}</span>
        {" data: "}
        <span className="font-tabular">
          {done.toLocaleString()} of {total.toLocaleString()} videos done
        </span>
        {remaining > 0 && (
          <>
            {" · "}
            <span className="text-ink-tertiary font-tabular">
              {remaining.toLocaleString()} remaining
            </span>
          </>
        )}
        {status.eta_seconds != null && status.eta_seconds > 0 && (
          <>
            {" · "}
            <span className="text-ink-tertiary font-tabular">
              ~{formatEta(status.eta_seconds)}
            </span>
          </>
        )}
        {status.failed > 0 && (
          <>
            {" · "}
            <span className="text-status-failed font-tabular">
              {status.failed} failed
            </span>
          </>
        )}
      </span>
      <div className="flex-1 max-w-[200px] h-1 rounded-full bg-amber-500/20 overflow-hidden">
        <div
          className={cn(
            "h-full bg-amber-500/60 transition-all",
            pct === 100 && "bg-status-ready",
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="text-ink-tertiary hover:text-ink-primary p-0.5 -m-0.5 shrink-0"
        title="Dismiss for this session"
        aria-label={`Dismiss ${label} backfill banner for this session`}
      >
        <X size={12} />
      </button>
    </div>
  );
}
