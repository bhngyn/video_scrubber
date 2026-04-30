/**
 * Visible toolbar for marker creation. The keyboard shortcuts I / O / M are
 * authoritative, but they aren't discoverable on first use — these buttons
 * surface the same actions and the live "pending in" state.
 *
 * Placed between the player and the timeline so the user sees it while
 * actually scrubbing video.
 */
import { CornerDownRight, CornerUpLeft, MapPin, X } from "lucide-react";

import { Button } from "./Button";
import { useMarkerSelection } from "@/store/markers";
import { usePlayhead } from "@/store/playhead";
import { formatTimecode, frameToTime } from "@/util/frames";
import {
  DEFAULT_MARKER_CATEGORY,
  DEFAULT_MARKER_COLOR,
  type MarkerCategoryRead,
  type MarkerCreate,
} from "@/lib/types";

interface Props {
  fps: number;
  categories: MarkerCategoryRead[] | undefined;
  onCreate: (payload: MarkerCreate) => void;
}

export function MarkerToolbar({ fps, categories, onCreate }: Props) {
  const pendingInFrame = useMarkerSelection((s) => s.pendingInFrame);
  const pendingInSeconds = useMarkerSelection((s) => s.pendingInSeconds);

  const defaultCat = (() => {
    if (categories && categories.length > 0) {
      return { slug: categories[0].slug, color: categories[0].color };
    }
    return { slug: DEFAULT_MARKER_CATEGORY, color: DEFAULT_MARKER_COLOR };
  })();

  const onMarkPoint = () => {
    const ph = usePlayhead.getState();
    onCreate({
      kind: "point",
      start_frame: ph.frame,
      start_seconds: ph.seconds,
      label: "",
      category: defaultCat.slug,
      color: defaultCat.color,
    });
  };

  const onMarkIn = () => {
    const ph = usePlayhead.getState();
    useMarkerSelection.getState().setPendingIn(ph.frame, ph.seconds);
  };

  const onMarkOut = () => {
    const sel = useMarkerSelection.getState();
    if (sel.pendingInFrame == null) return;
    const ph = usePlayhead.getState();
    const startFrame = Math.min(sel.pendingInFrame, ph.frame);
    const endFrame = Math.max(sel.pendingInFrame, ph.frame);
    onCreate({
      kind: "segment",
      start_frame: startFrame,
      start_seconds: frameToTime(startFrame, fps),
      end_frame: endFrame,
      end_seconds: frameToTime(endFrame, fps),
      label: "",
      category: defaultCat.slug,
      color: defaultCat.color,
    });
    useMarkerSelection.getState().clearPendingIn();
  };

  const onCancelIn = () => useMarkerSelection.getState().clearPendingIn();

  const hasIn = pendingInFrame != null && pendingInSeconds != null;

  return (
    <div className="px-3 py-1.5 border-b border-border bg-card flex items-center gap-2 text-xs">
      <span className="text-ink-tertiary uppercase tracking-wider">Mark</span>
      <Button
        size="sm"
        variant={hasIn ? "secondary" : "primary"}
        onClick={onMarkIn}
        title="Set the start of a segment at the playhead (shortcut: I)"
      >
        <CornerDownRight size={12} />
        In{" "}
        <kbd className="ml-1 px-1 py-0.5 rounded border border-border bg-page font-mono text-[10px]">
          I
        </kbd>
      </Button>
      <Button
        size="sm"
        variant={hasIn ? "primary" : "secondary"}
        disabled={!hasIn}
        onClick={onMarkOut}
        title={
          hasIn
            ? "Set the end of the segment and create the cut (shortcut: O)"
            : "Press I first to start a segment"
        }
      >
        <CornerUpLeft size={12} />
        Out{" "}
        <kbd className="ml-1 px-1 py-0.5 rounded border border-border bg-page font-mono text-[10px]">
          O
        </kbd>
      </Button>
      <Button
        size="sm"
        variant="secondary"
        onClick={onMarkPoint}
        title="Drop a point marker at the playhead (shortcut: M)"
      >
        <MapPin size={12} />
        Point{" "}
        <kbd className="ml-1 px-1 py-0.5 rounded border border-border bg-page font-mono text-[10px]">
          M
        </kbd>
      </Button>
      {hasIn && (
        <>
          <span className="ml-2 text-ink-secondary">
            Segment in at{" "}
            <span className="font-mono text-ink-primary">
              {formatTimecode(pendingInSeconds!)}
            </span>{" "}
            — scrub to the end and click Out.
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={onCancelIn}
            title="Cancel pending in (shortcut: Esc)"
            className="ml-1"
          >
            <X size={12} />
          </Button>
        </>
      )}
      <span className="ml-auto text-[10px] text-ink-tertiary">
        Segments become cuts in the assembly editor.
      </span>
    </div>
  );
}
