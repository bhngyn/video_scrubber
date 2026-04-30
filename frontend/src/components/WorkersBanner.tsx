/**
 * Persistent warning banner — surfaces when a required worker is missing.
 *
 * Investigators won't read CLAUDE.md or the user guide before they're
 * blocked. So when something the app depends on isn't running, we tell
 * them in-place: which worker, what it's required for, and the exact
 * command to start it. Click-through expands to per-worker rows.
 *
 * Quiet by design: when everything's healthy this renders nothing. The
 * fetch is cheap (15s poll) and refetches as soon as a worker comes up.
 */
import { useState } from "react";
import { AlertTriangle, ChevronDown, Copy, X } from "lucide-react";

import { useWorkersStatus } from "@/lib/queries";
import type { WorkerStatus } from "@/lib/types";
import { cn } from "@/lib/cn";


export function WorkersBanner() {
  const { data, isError } = useWorkersStatus();
  const [expanded, setExpanded] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  if (isError || !data) return null;
  if (!data.any_required_inactive) return null;
  if (dismissed) return null;

  const inactive = data.workers.filter((w) => !w.active && !w.optional);
  const inactiveOptional = data.workers.filter(
    (w) => !w.active && w.optional,
  );

  const summary = inactive
    .map((w) => stripParen(w.name))
    .join(", ");

  return (
    <div className="border-b border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200">
      <div className="px-4 py-2 flex items-start gap-3">
        <AlertTriangle size={14} className="shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0 text-prose-sm">
          <button
            type="button"
            className="text-left w-full flex items-baseline gap-2 group"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
          >
            <span className="font-medium">
              {inactive.length === 1 ? "Worker not running:" : "Workers not running:"}{" "}
              {summary}
            </span>
            <ChevronDown
              size={12}
              className={cn(
                "shrink-0 transition-transform",
                expanded && "rotate-180",
              )}
            />
            <span className="text-prose-xs opacity-70 ml-auto group-hover:opacity-100">
              {expanded ? "Hide details" : "How to fix"}
            </span>
          </button>
          {expanded && (
            <div className="mt-2 space-y-2">
              {inactive.map((w) => (
                <WorkerRow key={w.kind} worker={w} severity="required" />
              ))}
              {inactiveOptional.length > 0 && (
                <div className="pt-1 border-t border-amber-500/20">
                  <div className="text-prose-xs opacity-70 mb-1">
                    Optional (only flagged because a feature is opted into):
                  </div>
                  {inactiveOptional.map((w) => (
                    <WorkerRow key={w.kind} worker={w} severity="optional" />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss worker warning"
          className="shrink-0 p-1 -m-1 opacity-60 hover:opacity-100"
          title="Dismiss until next page load"
        >
          <X size={12} />
        </button>
      </div>
    </div>
  );
}


function WorkerRow({
  worker,
  severity,
}: {
  worker: WorkerStatus;
  severity: "required" | "optional";
}) {
  // Pull the first ``...`` block out of the help text so the user can
  // copy it directly. Falls back to the whole line if no fences.
  const cmd = extractFirstBacktick(worker.missing_help);
  return (
    <div
      className={cn(
        "rounded border px-2.5 py-1.5",
        severity === "required"
          ? "border-amber-500/30 bg-amber-500/5"
          : "border-amber-500/20 bg-transparent",
      )}
    >
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className="font-medium text-prose-sm">{worker.name}</span>
        <span className="text-prose-xs opacity-70 font-tabular">
          {worker.evidence}
        </span>
      </div>
      {worker.required_for.length > 0 && (
        <div className="text-prose-xs opacity-70 mt-0.5">
          Required for: {worker.required_for.join(", ")}.
        </div>
      )}
      <div className="mt-1.5 text-prose-xs">{worker.missing_help}</div>
      {cmd && (
        <button
          type="button"
          onClick={() => navigator.clipboard.writeText(cmd)}
          className="mt-1.5 inline-flex items-center gap-1.5 text-prose-xs font-mono px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20"
          title="Click to copy"
        >
          <Copy size={10} />
          <span className="truncate max-w-[420px]">{cmd}</span>
        </button>
      )}
    </div>
  );
}


function extractFirstBacktick(s: string): string | null {
  const match = s.match(/`([^`]+)`/);
  return match ? match[1] : null;
}


function stripParen(s: string): string {
  return s.replace(/\s*\([^)]*\)\s*$/, "");
}
