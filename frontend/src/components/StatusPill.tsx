import { cn } from "@/lib/cn";
import type { JobStatus } from "@/lib/types";

const STYLES: Record<JobStatus, string> = {
  pending: "bg-status-pending/15 text-ink-secondary border border-status-pending/30",
  processing: "bg-status-processing/15 text-status-processing border border-status-processing/40",
  ready: "bg-status-ready/15 text-status-ready border border-status-ready/40",
  failed: "bg-status-failed/15 text-status-failed border border-status-failed/40",
};

interface StatusPillProps {
  status: JobStatus;
  label?: string;
  className?: string;
}

export function StatusPill({ status, label, className }: StatusPillProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-xs font-medium",
        STYLES[status],
        className
      )}
    >
      {status === "processing" && (
        <span className="h-1.5 w-1.5 rounded-full bg-status-processing animate-pulse" />
      )}
      {label ?? status}
    </span>
  );
}
