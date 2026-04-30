/**
 * Banner shown above the player when ``VideoReview`` was opened via a
 * scene-match deep-link. Tells the investigator *why* they're here and
 * gives them a one-click way back to the source clip — without that
 * round-trip, match exploration is a one-way trip.
 *
 * The deep-link contract is set in MatchSummary's ``makeMatchLink``:
 *   ?seek=<frame>&sourceVideo=<id>&sourceFrame=<frame>
 *
 * VideoReview consumes ``seek`` directly (existing behaviour); this
 * banner consumes ``sourceVideo`` + ``sourceFrame`` and renders a
 * "Back to source" link. Auto-dismisses on the next playback transport
 * input (the investigator has taken control), or via the explicit ×.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, Sparkles, X } from "lucide-react";

import { useIncidentVideos } from "@/lib/queries";
import { truncate } from "@/lib/format";

interface MatchSourceBannerProps {
  incidentId: string;
  sourceVideoId: string;
  sourceFrame: number;
  /** Source-video FPS hint for the timestamp label; falls back to 30. */
  sourceFps?: number | null;
}

export function MatchSourceBanner({
  incidentId,
  sourceVideoId,
  sourceFrame,
  sourceFps,
}: MatchSourceBannerProps) {
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const [dismissed, setDismissed] = useState(false);

  // Auto-dismiss on the first transport interaction so the banner doesn't
  // hang around once the investigator starts exploring. Covers every key
  // bound by VideoReview's transport: J/K/L (play/scrub), `,`/`.` (frame
  // step), arrows (±1s and ±10s seek), and space (play/pause).
  useEffect(() => {
    if (dismissed) return;
    const TRANSPORT_KEYS = new Set([
      " ",
      "j",
      "k",
      "l",
      "J",
      "K",
      "L",
      ",",
      ".",
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
    ]);
    const onKey = (e: KeyboardEvent) => {
      if (TRANSPORT_KEYS.has(e.key)) setDismissed(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dismissed]);

  if (dismissed) return null;
  const source = videos.find((v) => v.id === sourceVideoId);
  if (!source) return null;

  const fps = sourceFps ?? source.fps ?? 30;
  const seconds = sourceFrame / fps;
  const filename = truncate(source.original_filename, 60);

  return (
    <div className="m-3 px-3 py-2 border border-accent/40 bg-accent/5 rounded text-sm flex items-center gap-3">
      <Sparkles size={14} className="text-accent shrink-0" />
      <div className="flex-1 min-w-0">
        <span className="text-ink-secondary">Suggested match from </span>
        <span
          className="font-medium text-ink-primary"
          title={source.original_filename}
        >
          {filename}
        </span>
        <span className="text-ink-secondary"> at </span>
        <span className="font-mono text-ink-primary">
          {formatTimestamp(seconds)}
        </span>
      </div>
      <Link
        to={`/incidents/${incidentId}/videos/${sourceVideoId}?seek=${sourceFrame}`}
        className="text-xs inline-flex items-center gap-1 text-accent hover:text-accent-dim shrink-0"
        replace
      >
        <ChevronLeft size={12} />
        Back to source
      </Link>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        className="text-ink-tertiary hover:text-ink-secondary shrink-0"
        aria-label="Dismiss banner"
      >
        <X size={14} />
      </button>
    </div>
  );
}

function formatTimestamp(seconds: number): string {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0)
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}
