import { Check } from "lucide-react";
import { cn } from "@/lib/cn";

export type SaveState = "idle" | "saving" | "saved" | "error";

interface AutosaveIndicatorProps {
  state: SaveState;
  errorMessage?: string;
  className?: string;
}

export function AutosaveIndicator({
  state,
  errorMessage,
  className,
}: AutosaveIndicatorProps) {
  if (state === "idle") return null;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs",
        state === "saving" && "text-ink-secondary",
        state === "saved" && "text-status-ready",
        state === "error" && "text-status-failed",
        className
      )}
    >
      {state === "saving" && <span className="animate-pulse">saving…</span>}
      {state === "saved" && (
        <>
          <Check size={12} />
          saved
        </>
      )}
      {state === "error" && <span title={errorMessage}>save failed</span>}
    </span>
  );
}
