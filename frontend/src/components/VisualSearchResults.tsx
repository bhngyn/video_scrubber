/**
 * Ranked-hit panel for visual search results.
 *
 * One row per hit: thumbnail crop with bbox overlay (when a detection),
 * filename + incident, similarity bar (0..100% rendered from raw cosine
 * for L2-normalized embeddings, so 1.0 → 100% and 0.5 → 50%), and a
 * jump-to-frame link. Click anywhere on the row navigates.
 *
 * Empty / error / loading are explicit so an investigator never sees a
 * silent panel.
 */
import { Link } from "react-router-dom";
import { ImageOff, Loader2 } from "lucide-react";

import { SpriteThumbnail } from "@/components/SpriteThumbnail";
import { truncate } from "@/lib/format";
import { cn } from "@/lib/cn";
import type { VisualSearchHit, VisualSearchResults as VSR } from "@/lib/types";

interface Props {
  results: VSR | undefined;
  isLoading: boolean;
  error: Error | null;
  emptyHint?: string;
}

export function VisualSearchResults({
  results,
  isLoading,
  error,
  emptyHint,
}: Props) {
  if (isLoading) {
    return (
      <div className="p-4 flex items-center gap-2 text-prose-sm text-ink-tertiary">
        <Loader2 size={14} className="animate-spin" />
        Searching the embedding library…
      </div>
    );
  }
  if (error) {
    return (
      <div className="m-3 rounded-md border border-status-failed/40 bg-status-failed/5 p-3 text-prose-sm text-status-failed">
        {error.message}
      </div>
    );
  }
  if (!results) return null;

  const hits = results.hits ?? [];
  if (hits.length === 0) {
    return (
      <div className="p-4 text-prose-sm text-ink-tertiary">
        <ImageOff size={14} className="inline mr-1.5 -mt-0.5" />
        No matches above similarity threshold {results.threshold.toFixed(2)}.
        {emptyHint && <p className="mt-1">{emptyHint}</p>}
        <p className="mt-2 text-prose-xs text-ink-tertiary font-tabular">
          Scanned {results.total_embeddings_scanned.toLocaleString()} embeddings
          in {results.elapsed_ms} ms · encoder {results.encoder}.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <header className="px-3 py-1.5 text-prose-xs text-ink-tertiary font-tabular border-b border-border bg-bg-base flex items-baseline justify-between">
        <span>
          {hits.length} hit{hits.length === 1 ? "" : "s"} · {results.elapsed_ms} ms
        </span>
        <span>encoder {results.encoder}</span>
      </header>
      <ul className="divide-y divide-border">
        {hits.map((h) => (
          <HitRow key={`${h.kind}-${h.video_id}-${h.frame_number}-${h.detection_id ?? "f"}`} hit={h} />
        ))}
      </ul>
    </div>
  );
}

function HitRow({ hit }: { hit: VisualSearchHit }) {
  // Render similarity in [-1, 1] as a 0..100% bar (clamped negatives
  // to 0). Honest: cosine on a random 384-d vector pair sits around
  // 0; 0.5 is "definitely related"; 0.85+ is "near-identical".
  const pct = Math.max(0, Math.min(1, hit.similarity)) * 100;
  return (
    <li>
      <Link
        to={`/incidents/${hit.incident_id}/videos/${hit.video_id}?seek=${hit.frame_number}`}
        className="flex items-start gap-3 p-2 hover:bg-card/60 transition-colors"
      >
        <div className="shrink-0 ring-1 ring-border rounded overflow-hidden">
          <SpriteThumbnail
            incidentId={hit.incident_id}
            videoId={hit.video_id}
            // SpriteThumbnail wants frame + fps; we don't have fps here —
            // the per-second sprite is good enough for a tile, and the
            // playhead jump uses the precise frame number anyway.
            fps={30}
            frame={hit.frame_number}
            width={120}
            className=""
          />
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-prose-sm text-ink-primary truncate" title={hit.original_filename}>
            {truncate(hit.original_filename, 38)}
            {hit.kind === "detection" && hit.class_name && (
              <span className="text-ink-tertiary text-prose-xs font-normal ml-1">
                · {hit.class_name}
              </span>
            )}
          </div>
          <div className="text-prose-xs text-ink-tertiary truncate" title={hit.incident_name}>
            {truncate(hit.incident_name, 32)}
          </div>
          <div className="text-prose-xs text-ink-tertiary font-tabular mt-0.5">
            frame {hit.frame_number.toLocaleString()} · {hit.seconds.toFixed(2)}s
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <div className="flex-1 max-w-[140px] h-1 rounded-full bg-bg-base overflow-hidden">
              <div
                className={cn(
                  "h-full transition-all",
                  pct >= 85
                    ? "bg-status-ready"
                    : pct >= 60
                      ? "bg-amber-500"
                      : "bg-status-pending",
                )}
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="text-prose-xs text-ink-tertiary font-tabular">
              {(hit.similarity * 100).toFixed(1)}%
            </span>
          </div>
        </div>
      </Link>
    </li>
  );
}
