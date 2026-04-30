/**
 * Moments tab content. Each row is a phash cluster — a single event in the
 * world, witnessed from N angles. Multi-thumbnail strip on the left,
 * confidence pip + witness count + duration on the right.
 *
 * The threshold slider drives the underlying scene-match query (and thus
 * the master timeline marks) via the shared `useCaseBoardSelection` store.
 */
import { useEffect, useMemo, useState } from "react";
import { Layers, Sparkles } from "lucide-react";

import { computeMoments, type Moment } from "@/lib/moments";
import {
  useIncidentSceneMatches,
  useIncidentVideos,
} from "@/lib/queries";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { SpriteThumbnail } from "../SpriteThumbnail";
import { ConfidencePip } from "../SceneMatchStrip";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";
import type { VideoRead } from "@/lib/types";

interface MomentsListProps {
  incidentId: string;
}

export function MomentsList({ incidentId }: MomentsListProps) {
  const threshold = useCaseBoardSelection((s) => s.threshold);
  const setThreshold = useCaseBoardSelection((s) => s.setThreshold);
  const selectedMomentId = useCaseBoardSelection((s) => s.selectedMomentId);
  const hoverMomentId = useCaseBoardSelection((s) => s.hoverMomentId);
  const { data: scene } = useIncidentSceneMatches(incidentId, threshold);
  const { data: videos = [] } = useIncidentVideos(incidentId);

  const moments = useMemo<Moment[]>(
    () => (scene ? computeMoments(scene) : []),
    [scene],
  );
  const videoById = useMemo(() => {
    const m = new Map<string, VideoRead>();
    for (const v of videos) m.set(v.id, v);
    return m;
  }, [videos]);

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-border">
        <div className="flex items-center justify-between">
          <div className="text-prose-base text-ink-primary inline-flex items-center gap-2">
            <Sparkles size={14} className="text-accent" />
            <span>{moments.length} moment{moments.length === 1 ? "" : "s"}</span>
          </div>
          <ThresholdSlider value={threshold} onChange={setThreshold} />
        </div>
        <div className="text-prose-xs text-ink-tertiary mt-1.5">
          Each row is one event in the world, seen from N angles. Click to
          inspect, then watch as multi-angle, save as a sync group, or add
          to an assembly.
        </div>
      </div>
      {moments.length === 0 && (
        <div className="px-6 py-12 text-center text-prose-sm text-ink-tertiary">
          No phash matches at threshold {threshold}.
          <br />
          {scene
            ? "Loosen the threshold to see weaker matches."
            : "Waiting for the phash job to complete on each video."}
        </div>
      )}
      <ul className="flex-1 overflow-y-auto">
        {moments.map((moment) => {
          const isSelected = moment.id === selectedMomentId;
          const isHover = moment.id === hoverMomentId;
          return (
            <li
              key={moment.id}
              onMouseEnter={() =>
                useCaseBoardSelection.getState().setHoverMoment(moment.id)
              }
              onMouseLeave={() =>
                useCaseBoardSelection.getState().setHoverMoment(null)
              }
            >
              <button
                type="button"
                onClick={() =>
                  useCaseBoardSelection.getState().selectMoment(moment.id)
                }
                className={cn(
                  "w-full text-left flex items-center gap-3 px-4 py-3 transition-colors",
                  "border-b border-border",
                  isSelected
                    ? "bg-card"
                    : isHover
                    ? "bg-card/60"
                    : "hover:bg-card/40",
                )}
              >
                <WitnessThumbs
                  incidentId={incidentId}
                  moment={moment}
                  videoById={videoById}
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 text-prose-sm text-ink-primary">
                    <span>{moment.witness_count} cameras</span>
                    <span className="text-ink-tertiary">·</span>
                    <span className="font-tabular text-ink-secondary">
                      {formatTimecode(moment.representative_seconds)}
                    </span>
                  </div>
                  <div className="text-prose-xs text-ink-tertiary truncate mt-0.5">
                    {moment.witnesses
                      .map((w) => videoById.get(w.video_id)?.original_filename ?? "")
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
                <div className="flex flex-col items-end gap-1 shrink-0">
                  <ConfidencePip distance={Math.round(moment.mean_distance)} />
                  <span className="text-[10px] text-ink-tertiary font-tabular">
                    {durationLabel(moment)}
                  </span>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function durationLabel(moment: Moment): string {
  // Use the longest witness's frames over its fps for an honest duration.
  const longest = moment.witnesses.reduce((acc, w) => {
    const frames = w.end_frame - w.start_frame;
    return frames > acc.frames ? { frames, seconds: w.end_seconds - w.start_seconds } : acc;
  }, { frames: 0, seconds: 0 });
  if (longest.seconds < 1) return "<1s";
  if (longest.seconds < 60) return `${longest.seconds.toFixed(1)}s`;
  return `${Math.floor(longest.seconds / 60)}:${String(Math.round(longest.seconds % 60)).padStart(2, "0")}`;
}

function WitnessThumbs({
  incidentId,
  moment,
  videoById,
}: {
  incidentId: string;
  moment: Moment;
  videoById: Map<string, VideoRead>;
}) {
  const witnesses = moment.witnesses.slice(0, 3);
  const overflow = moment.witnesses.length - witnesses.length;
  return (
    <div className="flex items-center gap-1 shrink-0">
      {witnesses.map((w) => {
        const v = videoById.get(w.video_id);
        return (
          <SpriteThumbnail
            key={w.video_id}
            incidentId={incidentId}
            videoId={w.video_id}
            fps={v?.fps ?? 30}
            frame={w.start_frame}
            width={56}
            className="ring-1 ring-border"
          />
        );
      })}
      {overflow > 0 && (
        <div
          className="rounded-sm flex items-center justify-center text-[11px] font-medium text-ink-tertiary bg-page ring-1 ring-border font-tabular"
          style={{ width: 32, height: 32 }}
        >
          <Layers size={10} className="mr-0.5" />
          +{overflow}
        </div>
      )}
    </div>
  );
}

function ThresholdSlider({
  value,
  onChange,
}: {
  value: number;
  onChange: (n: number) => void;
}) {
  // Local draft for visual feedback during drag; commit to the store (which
  // re-fetches the scene-match query) only after a 200 ms quiet window.
  // Without this debounce, dragging the slider 0→20 fires ~20 distinct
  // backend NumPy brute-forces and accumulates 20 stale React Query caches.
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);
  useEffect(() => {
    if (draft === value) return;
    const id = window.setTimeout(() => onChange(draft), 200);
    return () => window.clearTimeout(id);
  }, [draft, value, onChange]);

  return (
    <label className="inline-flex items-center gap-2 text-prose-xs text-ink-tertiary">
      <span className="uppercase tracking-wider text-[10px]">Δ</span>
      <input
        type="range"
        min={0}
        max={20}
        value={draft}
        onChange={(e) => setDraft(Number(e.target.value))}
        className="w-24 accent-accent"
        aria-label="Hamming distance threshold"
      />
      <span className="font-tabular text-ink-secondary w-6 text-right">
        {draft}
      </span>
    </label>
  );
}
