/**
 * Multi-mode reverse-search panel — combines phash + embedding results.
 *
 * The two modes catch different things:
 *  - **phash** (DCT hash on the thumb sprite) is exact-shot detection —
 *    finds re-encodes and near-identical compositions. Sub-100ms.
 *  - **embedding** (DINOv2 cosine similarity on the source frame) is
 *    semantic — same scene from different angles, same person across
 *    cameras, etc. Sub-500ms.
 *
 * Showing both with mode badges lets the investigator calibrate which
 * signal is firing on a given query.
 */
import { useEffect, useMemo, useState } from "react";
import { Loader2, Search, X } from "lucide-react";
import { Link } from "react-router-dom";

import { SpriteThumbnail } from "@/components/SpriteThumbnail";
import { api } from "@/lib/api";
import { truncate } from "@/lib/format";
import { useVisualSearchFromFrameRegion } from "@/lib/queries";
import type {
  PhashSearchResults,
  VisualSearchResults,
} from "@/lib/types";
import { cn } from "@/lib/cn";


interface Props {
  videoId: string;
  frame: number;
  onClose: () => void;
}

interface PhashAtResp {
  video_id: string;
  frame_number: number;
  seconds: number;
  phash: number;
  queried_frame: number;
  frame_delta: number;
}


export function UnifiedSearchPanel({ videoId, frame, onClose }: Props) {
  const [phashRes, setPhashRes] = useState<PhashSearchResults | null>(null);
  const [phashErr, setPhashErr] = useState<string | null>(null);
  const [phashLoading, setPhashLoading] = useState(true);

  const embeddingMutation = useVisualSearchFromFrameRegion();

  // Kick off phash query immediately — it's fast and gives the user
  // visible results within ~100ms.
  useEffect(() => {
    let cancelled = false;
    setPhashLoading(true);
    setPhashErr(null);
    setPhashRes(null);

    (async () => {
      try {
        const at = await api.get<PhashAtResp>(
          `/api/videos/${videoId}/phash-at?frame=${frame}`,
        );
        const search = await api.get<PhashSearchResults>(
          `/api/phash-search?phash=${at.phash}&threshold=14&top_k=20&exclude_video=${videoId}`,
        );
        if (!cancelled) setPhashRes(search);
      } catch (e) {
        if (!cancelled)
          setPhashErr(e instanceof Error ? e.message : "phash search failed");
      } finally {
        if (!cancelled) setPhashLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [videoId, frame]);

  // Embedding search runs once on mount.
  useEffect(() => {
    embeddingMutation.mutate({
      video_id: videoId,
      frame,
      exclude_source_video: true,
    });
    // We intentionally do NOT depend on the mutation object — it's stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId, frame]);

  const embeddingResults = embeddingMutation.data ?? null;
  const embeddingErr = embeddingMutation.error;
  const embeddingLoading = embeddingMutation.isPending;

  // Merge: build a map keyed by (video_id|frame_number) so the same
  // moment matched by both modes shows up once with a multi-mode badge.
  const merged = useMemo(
    () => mergeResults(phashRes, embeddingResults),
    [phashRes, embeddingResults],
  );

  return (
    <div className="flex flex-col h-full bg-bg-base">
      <header className="flex items-center justify-between px-3 py-2 border-b border-border">
        <div className="flex items-center gap-2 text-prose-sm">
          <Search size={14} />
          <span className="font-medium">Find this frame</span>
          <span className="text-prose-xs text-ink-tertiary font-tabular">
            (frame {frame.toLocaleString()})
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close search panel"
          className="text-ink-tertiary hover:text-ink-primary p-1 -m-1"
        >
          <X size={14} />
        </button>
      </header>

      <div className="px-3 py-1.5 text-prose-xs text-ink-tertiary border-b border-border bg-card flex items-center gap-3 font-tabular">
        <Stat
          label="phash"
          loading={phashLoading}
          ms={phashRes?.elapsed_ms}
          count={phashRes?.hits.length}
          err={phashErr}
        />
        <Stat
          label="embedding"
          loading={embeddingLoading}
          ms={embeddingResults?.elapsed_ms}
          count={embeddingResults?.hits.length}
          err={
            embeddingErr instanceof Error ? embeddingErr.message : null
          }
        />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        {merged.length === 0 && !phashLoading && !embeddingLoading && (
          <p className="p-4 text-prose-sm text-ink-tertiary">
            No matches in either mode.
          </p>
        )}
        <ul className="divide-y divide-border">
          {merged.map((m) => (
            <li key={`${m.video_id}-${m.frame_number}`}>
              <Link
                to={`/incidents/${m.incident_id}/videos/${m.video_id}?seek=${m.frame_number}&sourceVideo=${videoId}&sourceFrame=${frame}`}
                className="flex items-start gap-3 p-2 hover:bg-card/60"
              >
                <div className="shrink-0 ring-1 ring-border rounded overflow-hidden">
                  <SpriteThumbnail
                    incidentId={m.incident_id}
                    videoId={m.video_id}
                    fps={30}
                    frame={m.frame_number}
                    width={100}
                    className=""
                  />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-prose-sm truncate">
                    {truncate(m.original_filename, 36)}
                  </div>
                  <div className="text-prose-xs text-ink-tertiary truncate">
                    {truncate(m.incident_name, 32)}
                  </div>
                  <div className="text-prose-xs text-ink-tertiary font-tabular mt-0.5">
                    frame {m.frame_number.toLocaleString()} ·{" "}
                    {m.seconds.toFixed(2)}s
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-prose-xs">
                    {m.phash_distance != null && (
                      <ModeBadge
                        kind="phash"
                        label={`d=${m.phash_distance}`}
                        score={1 - m.phash_distance / 64}
                      />
                    )}
                    {m.embedding_similarity != null && (
                      <ModeBadge
                        kind="embedding"
                        label={`${(m.embedding_similarity * 100).toFixed(0)}%`}
                        score={Math.max(0, Math.min(1, m.embedding_similarity))}
                      />
                    )}
                  </div>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}


function Stat({
  label,
  loading,
  ms,
  count,
  err,
}: {
  label: string;
  loading: boolean;
  ms: number | undefined;
  count: number | undefined;
  err: string | null;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="uppercase tracking-wider">{label}</span>
      {loading ? (
        <Loader2 size={10} className="animate-spin" />
      ) : err ? (
        <span className="text-status-failed">!</span>
      ) : (
        <>
          <span>{count ?? 0} hits</span>
          {ms != null && <span>· {ms} ms</span>}
        </>
      )}
    </span>
  );
}


function ModeBadge({
  kind,
  label,
  score,
}: {
  kind: "phash" | "embedding";
  label: string;
  score: number;
}) {
  const tone =
    score >= 0.85
      ? "bg-status-ready/15 text-status-ready border-status-ready/40"
      : score >= 0.6
        ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40"
        : "bg-card text-ink-tertiary border-border";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-prose-xs font-tabular",
        tone,
      )}
    >
      <span className="uppercase tracking-wider text-[9px]">{kind}</span>
      <span>{label}</span>
    </span>
  );
}


// ---------------------------------------------------------------------------
// merge helpers
// ---------------------------------------------------------------------------


interface MergedHit {
  incident_id: string;
  incident_name: string;
  video_id: string;
  original_filename: string;
  frame_number: number;
  seconds: number;
  phash_distance: number | null;
  embedding_similarity: number | null;
  /** Composite rank: lower is better. */
  _rank: number;
}


function mergeResults(
  phash: PhashSearchResults | null,
  embedding: VisualSearchResults | null,
): MergedHit[] {
  const map = new Map<string, MergedHit>();

  for (const h of phash?.hits ?? []) {
    const key = `${h.video_id}|${h.frame_number}`;
    const phashScore = 1 - h.distance / 64; // 0..1
    const existing = map.get(key);
    if (existing) {
      existing.phash_distance = h.distance;
      existing._rank = Math.min(existing._rank, 1 - phashScore);
    } else {
      map.set(key, {
        incident_id: h.incident_id,
        incident_name: h.incident_name,
        video_id: h.video_id,
        original_filename: h.original_filename,
        frame_number: h.frame_number,
        seconds: h.seconds,
        phash_distance: h.distance,
        embedding_similarity: null,
        _rank: 1 - phashScore,
      });
    }
  }

  for (const h of embedding?.hits ?? []) {
    if (h.kind !== "frame") continue; // detection-mode results don't merge cleanly with frame-level phash
    const key = `${h.video_id}|${h.frame_number}`;
    const existing = map.get(key);
    if (existing) {
      existing.embedding_similarity = h.similarity;
      existing._rank = Math.min(existing._rank, 1 - h.similarity);
    } else {
      map.set(key, {
        incident_id: h.incident_id,
        incident_name: h.incident_name,
        video_id: h.video_id,
        original_filename: h.original_filename,
        frame_number: h.frame_number,
        seconds: h.seconds,
        phash_distance: null,
        embedding_similarity: h.similarity,
        _rank: 1 - h.similarity,
      });
    }
  }

  return [...map.values()].sort((a, b) => a._rank - b._rank);
}
