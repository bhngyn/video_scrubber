/**
 * Inline confirm banner that appears in a lane after the user has clicked one
 * marker on the reference lane and another on a non-reference lane. Pressing
 * "Snap" commits the recomputed offset; "Cancel" clears the candidate.
 */
import { Check, X } from "lucide-react";

import { Button } from "@/components/Button";
import { formatOffsetSeconds } from "./syncMath";

interface Props {
  refMarkerLabel: string;
  refMarkerSeconds: number;
  proposedOffsetFrames: number;
  proposedFps: number;
  onSnap: () => void;
  onCancel: () => void;
  busy?: boolean;
}

export function SnapBanner({
  refMarkerLabel,
  refMarkerSeconds,
  proposedOffsetFrames,
  proposedFps,
  onSnap,
  onCancel,
  busy,
}: Props) {
  return (
    <div className="absolute inset-x-0 bottom-0 z-10 bg-card/95 border-t border-accent-dim px-3 py-1.5 flex items-center gap-3 text-xs">
      <span className="text-ink-secondary">
        Snap to{" "}
        <span className="text-ink-primary font-medium">
          {refMarkerLabel || "(unlabeled)"}
        </span>{" "}
        at{" "}
        <span className="font-mono text-ink-primary">
          {refMarkerSeconds.toFixed(2)}s
        </span>
        ?{" "}
        <span className="text-ink-tertiary">
          new offset{" "}
          <span className="font-mono">
            {formatOffsetSeconds(proposedOffsetFrames, proposedFps)} ({proposedOffsetFrames}f)
          </span>
        </span>
      </span>
      <span className="ml-auto flex items-center gap-1.5">
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
          <X size={12} /> Cancel
        </Button>
        <Button size="sm" variant="primary" onClick={onSnap} disabled={busy}>
          <Check size={12} /> {busy ? "Syncing…" : "Snap"}
        </Button>
      </span>
    </div>
  );
}
