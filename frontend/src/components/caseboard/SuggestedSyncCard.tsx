/**
 * "Suggested matching scene" banner — surfaces the highest-confidence
 * cross-camera scene that the investigator hasn't synced yet, so the path
 * from "we have phash matches" to "we have a sync group" is one click.
 *
 * Lives at the top of the Case Board (above the tab strip) so it stays
 * visible even when the rail shows an inspector. Self-hides when there's
 * no auto-syncable candidate at the current similarity threshold.
 *
 * Accept → POST /sync-groups with phash-derived offsets, then navigate to
 * SyncReview. Dismiss → localStorage so this same scene won't suggest again
 * for this incident.
 */
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Loader2, Sparkles, X } from "lucide-react";

import {
  useCreateSyncGroup,
  useIncidentSceneMatches,
  useIncidentVideos,
  useSyncGroups,
} from "@/lib/queries";
import {
  computeMoments,
  fpsMap,
  isAutoSyncCandidate,
  syncOffsetsForMoment,
} from "@/lib/moments";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";

interface SuggestedSyncCardProps {
  incidentId: string;
}

const DISMISSED_KEY = (incidentId: string) =>
  `video-explorer:dismissed-sync-suggestions:${incidentId}`;

function readDismissed(incidentId: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(DISMISSED_KEY(incidentId));
    if (!raw) return new Set();
    return new Set(JSON.parse(raw) as string[]);
  } catch {
    return new Set();
  }
}

function writeDismissed(incidentId: string, ids: Set<string>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      DISMISSED_KEY(incidentId),
      JSON.stringify([...ids]),
    );
  } catch {
    // localStorage quota — silent fallback to in-memory only.
  }
}

export function SuggestedSyncCard({ incidentId }: SuggestedSyncCardProps) {
  const threshold = useCaseBoardSelection((s) => s.threshold);
  const { data: scene } = useIncidentSceneMatches(incidentId, threshold);
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const { data: existingSyncGroups = [] } = useSyncGroups(incidentId);
  const createSyncGroup = useCreateSyncGroup(incidentId);
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState<Set<string>>(() =>
    readDismissed(incidentId),
  );
  const [busyId, setBusyId] = useState<string | null>(null);

  const candidate = useMemo(() => {
    if (!scene) return null;
    const moments = computeMoments(scene);
    const fps = fpsMap(videos);
    const groupedVideos = new Set<string>();
    for (const g of existingSyncGroups) {
      for (const m of g.members) groupedVideos.add(m.video_id);
    }
    // The first auto-sync-suitable moment whose witnesses include at least one
    // video that isn't already in a sync group, and whose moment id isn't
    // dismissed.
    return (
      moments.find((m) => {
        if (dismissed.has(m.id)) return false;
        if (!isAutoSyncCandidate(m, fps)) return false;
        return m.witnesses.some((w) => !groupedVideos.has(w.video_id));
      }) ?? null
    );
  }, [scene, videos, existingSyncGroups, dismissed]);

  if (!candidate) return null;

  const onAccept = async () => {
    setBusyId(candidate.id);
    try {
      const offsets = syncOffsetsForMoment(candidate, fpsMap(videos));
      const created = await createSyncGroup.mutateAsync({
        name: `Scene · ${formatTimecode(candidate.representative_seconds)}`,
        members: offsets.map((o) => ({
          video_id: o.video_id,
          offset_frames: o.offset_frames,
        })),
      });
      navigate(`/incidents/${incidentId}/sync-groups/${created.id}`);
    } finally {
      setBusyId(null);
    }
  };

  const onDismiss = () => {
    const next = new Set(dismissed);
    next.add(candidate.id);
    setDismissed(next);
    writeDismissed(incidentId, next);
  };

  return (
    <div className="rounded-md border border-accent/40 bg-accent/5 p-3 flex items-start gap-3">
      <span
        className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-accent/20 shrink-0 mt-0.5"
        aria-hidden="true"
      >
        <Sparkles size={12} className="text-accent" />
      </span>
      <div className="flex-1 min-w-0">
        <div className="text-prose-sm text-ink-primary">
          Suggested matching scene
        </div>
        <div className="text-prose-xs text-ink-tertiary mt-0.5">
          {candidate.witness_count} cameras captured what looks like the same
          scene around{" "}
          <span className="font-tabular text-ink-secondary">
            {formatTimecode(candidate.representative_seconds)}
          </span>
          . Sync them together?
        </div>
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={onAccept}
            disabled={busyId === candidate.id}
            className={cn(
              "h-7 px-2.5 rounded text-prose-xs font-medium",
              "bg-accent text-page hover:bg-accent/90 transition-colors",
              "inline-flex items-center gap-1.5 disabled:opacity-60",
            )}
          >
            {busyId === candidate.id ? (
              <Loader2 size={12} className="animate-spin" />
            ) : null}
            Accept
          </button>
          <button
            type="button"
            onClick={() =>
              useCaseBoardSelection.getState().selectMoment(candidate.id)
            }
            className="h-7 px-2.5 rounded text-prose-xs text-ink-secondary hover:text-ink-primary hover:bg-card transition-colors"
          >
            Inspect
          </button>
        </div>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss suggestion"
        className="text-ink-tertiary hover:text-ink-primary p-1 -m-1 shrink-0"
      >
        <X size={12} />
      </button>
    </div>
  );
}
