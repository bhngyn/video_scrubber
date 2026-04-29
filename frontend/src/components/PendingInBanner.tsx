/**
 * Banner shown between the player and timeline while the user has pressed
 * ``I`` to set a segment in-point but hasn't yet pressed ``O`` to finish.
 *
 * Reading the pending state directly from Zustand keeps this component
 * cheap — it only re-renders when ``pendingInFrame`` toggles in/out, not
 * every time the playhead moves.
 */
import { useMarkerSelection } from "@/store/markers";
import { formatFrameLabel, formatTimecode, frameToTime } from "@/util/frames";

interface PendingInBannerProps {
  fps: number;
}

export function PendingInBanner({ fps }: PendingInBannerProps) {
  const pendingInFrame = useMarkerSelection((s) => s.pendingInFrame);
  if (pendingInFrame == null) return null;
  const seconds = frameToTime(pendingInFrame, fps);
  return (
    <div
      className="mx-3 mt-2 px-3 py-1.5 rounded border bg-[rgba(255,178,36,0.12)] border-[rgba(255,178,36,0.45)] text-xs flex items-center gap-3"
      role="status"
      aria-live="polite"
    >
      <span className="inline-block w-2 h-2 rounded-full bg-[#ffb224] shrink-0" />
      <span className="text-ink-primary">
        Segment in set at{" "}
        <span className="font-mono">{formatTimecode(seconds)}</span>{" "}
        <span className="font-mono text-ink-tertiary">{formatFrameLabel(pendingInFrame)}</span>
      </span>
      <span className="ml-auto text-ink-secondary">
        Press <kbd className="px-1 py-0.5 bg-card rounded border border-border font-mono">O</kbd> to end
        {" · "}
        <kbd className="px-1 py-0.5 bg-card rounded border border-border font-mono">Esc</kbd> to cancel
      </span>
    </div>
  );
}
