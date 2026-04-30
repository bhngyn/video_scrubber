/**
 * Quiet strip of scene matches for the current playhead, mounted under the
 * player on Mark mode.
 *
 * The strip auto-hides when there are no matches for the current playhead
 * frame so it doesn't sit empty. Shift-click on a thumb opens the multi-angle
 * player (orchestrated via `useCaseBoardSelection`'s `multiAngleMomentId`).
 *
 * Sourced from the same `useIncidentSceneMatches` query the workspace uses,
 * so opening Mark after browsing the Scenes tab is instant. Matches come
 * from DINOv2 cosine similarity over frame embeddings.
 */
import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { Sparkles } from "lucide-react";

import { computeMoments } from "@/lib/moments";
import {
  useIncidentSceneMatches,
  useIncidentVideos,
} from "@/lib/queries";
import { usePlayhead } from "@/store/playhead";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { SpriteThumbnail } from "./SpriteThumbnail";
import { Tip } from "./Tooltip";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";

interface SceneMatchStripProps {
  incidentId: string;
  videoId: string;
}

interface MatchView {
  videoId: string;
  filename: string;
  frame: number;
  seconds: number;
  fps: number;
  similarity: number;
  momentId: string;
}

/** Width of a single thumb in the strip. Kept identical to the multi-angle
 *  picker so the same eye anchors land on the same thumbs across views. */
const THUMB_W = 88;
const MAX_THUMBS = 8;

export function SceneMatchStrip({ incidentId, videoId }: SceneMatchStripProps) {
  const threshold = useCaseBoardSelection((s) => s.threshold);
  const { data: sceneMatches } = useIncidentSceneMatches(incidentId, threshold);
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const playhead = usePlayhead((s) => s.frame);
  const navigate = useNavigate();

  const moments = useMemo(
    () => (sceneMatches ? computeMoments(sceneMatches) : []),
    [sceneMatches]
  );

  // For the current playhead, find moments whose THIS-video witness's frame
  // range contains the playhead. Then surface the OTHER witnesses as match
  // candidates.
  const matches = useMemo<MatchView[]>(() => {
    const out: MatchView[] = [];
    const fpsByVideo = new Map(videos.map((v) => [v.id, v.fps ?? 30]));
    const filenameByVideo = new Map(
      videos.map((v) => [v.id, v.original_filename])
    );
    for (const moment of moments) {
      const here = moment.witnesses.find((w) => w.video_id === videoId);
      if (!here) continue;
      // Allow a small tolerance — sample bands can be slightly mis-aligned
      // relative to the user's playhead at scrub speed.
      if (playhead < here.start_frame - 30 || playhead > here.end_frame + 30) {
        continue;
      }
      for (const w of moment.witnesses) {
        if (w.video_id === videoId) continue;
        out.push({
          videoId: w.video_id,
          filename: filenameByVideo.get(w.video_id) ?? "video",
          frame: w.start_frame,
          seconds: w.start_seconds,
          fps: fpsByVideo.get(w.video_id) ?? 30,
          similarity: w.mean_similarity,
          momentId: moment.id,
        });
      }
    }
    // Most-confident first (higher similarity = stronger); cap.
    out.sort((a, b) => b.similarity - a.similarity);
    return out.slice(0, MAX_THUMBS);
  }, [moments, videoId, playhead, videos]);

  if (matches.length === 0) return null;

  const onClick = (m: MatchView, shift: boolean) => {
    if (shift) {
      useCaseBoardSelection.getState().selectMoment(m.momentId);
      useCaseBoardSelection.getState().openMultiAngle(m.momentId);
      navigate(`/incidents/${incidentId}`);
      return;
    }
    navigate(
      `/incidents/${incidentId}/videos/${m.videoId}?seek=${m.frame}&sourceVideo=${videoId}&sourceFrame=${playhead}`
    );
  };

  return (
    <div className="border-t border-border bg-panel/60 px-3 py-2">
      <div className="flex items-center gap-2 mb-1.5 text-[10px] uppercase tracking-wider text-ink-tertiary">
        <Sparkles size={10} />
        <span>Witnesses · {matches.length}</span>
        <span className="text-ink-tertiary/70 normal-case tracking-normal">
          · shift-click to watch as multi-angle
        </span>
      </div>
      <div className="flex gap-2 overflow-x-auto">
        {matches.map((m) => (
          <Tip
            key={`${m.momentId}:${m.videoId}`}
            label={
              <span className="block max-w-[200px]">
                <span className="block truncate">{m.filename}</span>
                <span className="block text-ink-tertiary font-tabular">
                  {formatTimecode(m.seconds)} · ≥{m.similarity.toFixed(2)}
                </span>
              </span>
            }
            side="top"
          >
            <button
              type="button"
              onClick={(e) => onClick(m, e.shiftKey)}
              className={cn(
                "relative shrink-0 rounded-sm overflow-hidden",
                "ring-1 ring-border hover:ring-accent transition-colors",
                "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
              )}
              style={{ width: THUMB_W }}
            >
              <SpriteThumbnail
                incidentId={incidentId}
                videoId={m.videoId}
                fps={m.fps}
                frame={m.frame}
                width={THUMB_W}
              />
              <ConfidencePip
                similarity={m.similarity}
                className="absolute top-1 right-1"
              />
            </button>
          </Tip>
        ))}
      </div>
    </div>
  );
}

/** Solid dot at high similarity (≥0.95), hollow at lower. Used identically
 *  in the Scenes list so the language is consistent across surfaces. */
export function ConfidencePip({
  similarity,
  className,
}: {
  similarity: number;
  className?: string;
}) {
  const tight = similarity >= 0.95;
  const moderate = similarity >= 0.85;
  return (
    <span
      className={cn(
        "block w-2 h-2 rounded-full border",
        tight && "bg-accent border-accent",
        !tight && moderate && "bg-accent/40 border-accent/70",
        !tight && !moderate && "bg-transparent border-ink-tertiary",
        className,
      )}
      title={`Cosine similarity ${similarity.toFixed(2)}`}
    />
  );
}
