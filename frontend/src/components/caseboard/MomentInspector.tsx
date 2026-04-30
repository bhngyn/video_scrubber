/**
 * Activity-rail inspector for a selected matching scene — one phash
 * cluster, observed by N cameras.
 *
 * Three primary actions, all wired to existing API endpoints:
 *
 *   - Watch as multi-angle      → opens MultiAnglePlayer (no persistence)
 *   - Save as sync group        → POST /incidents/{id}/sync-groups
 *   - Send scene to assembly    → POST /assemblies/{id}/segments per witness
 *     (or create a new assembly if none exist)
 *
 * The list of witnesses is sorted by start_seconds (the camera that started
 * recording earliest first); each row shows filename, source frame range,
 * confidence pip, and a small jump-to-Review button.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Eye, Layers, Loader2, Play, Users, X } from "lucide-react";

import { Button } from "../Button";
import { ConfidencePip } from "../SceneMatchStrip";
import { SpriteThumbnail } from "../SpriteThumbnail";
import {
  useAddAssemblySegment,
  useAssemblies,
  useCreateAssembly,
  useCreateSyncGroup,
  useIncidentVideos,
} from "@/lib/queries";
import {
  fpsMap,
  syncOffsetsForMoment,
  type Moment,
} from "@/lib/moments";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { segmentsForMatchingScene } from "@/lib/assembly";
import { formatFrameLabel, formatTimecode } from "@/util/frames";
import type { AssemblyRead, VideoRead } from "@/lib/types";
import { cn } from "@/lib/cn";

interface MomentInspectorProps {
  incidentId: string;
  moment: Moment;
}

export function MomentInspector({ incidentId, moment }: MomentInspectorProps) {
  const navigate = useNavigate();
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const { data: assemblies = [] } = useAssemblies(incidentId);
  const createSyncGroup = useCreateSyncGroup(incidentId);
  const createAssembly = useCreateAssembly(incidentId);
  const [savingSync, setSavingSync] = useState(false);
  const [showAssemblyPicker, setShowAssemblyPicker] = useState(false);
  const [creatingAssembly, setCreatingAssembly] = useState(false);

  const videoById = new Map<string, VideoRead>();
  for (const v of videos) videoById.set(v.id, v);

  const onMultiAngle = () =>
    useCaseBoardSelection.getState().openMultiAngle(moment.id);

  const onSaveSync = async () => {
    setSavingSync(true);
    try {
      const offsets = syncOffsetsForMoment(moment, fpsMap(videos));
      const created = await createSyncGroup.mutateAsync({
        name: `Scene ${formatTimecode(moment.representative_seconds)}`,
        members: offsets.map((o) => ({
          video_id: o.video_id,
          offset_frames: o.offset_frames,
        })),
      });
      navigate(`/incidents/${incidentId}/sync-groups/${created.id}`);
    } finally {
      setSavingSync(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 p-4">
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-prose-xs uppercase tracking-wider text-ink-tertiary">
            Matching scene
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-prose-xl text-ink-primary font-tabular">
              {formatTimecode(moment.representative_seconds)}
            </span>
            <ConfidencePip distance={Math.round(moment.mean_distance)} />
          </div>
          <div className="mt-1 text-prose-xs text-ink-tertiary">
            <span className="font-tabular">{moment.witness_count}</span>{" "}
            cameras captured this scene · mean similarity{" "}
            <span className="font-tabular">Δ{Math.round(moment.mean_distance)}</span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => useCaseBoardSelection.getState().clearSelection()}
          aria-label="Close panel"
          className="text-ink-tertiary hover:text-ink-primary p-1 -m-1 shrink-0"
        >
          <X size={16} />
        </button>
      </header>

      <ul className="flex flex-col gap-2">
        {moment.witnesses.map((w) => {
          const v = videoById.get(w.video_id);
          if (!v) return null;
          return (
            <li
              key={w.video_id}
              className="flex items-center gap-3 p-2 rounded-md border border-border bg-card"
            >
              <SpriteThumbnail
                incidentId={incidentId}
                videoId={w.video_id}
                fps={v.fps ?? 30}
                frame={w.start_frame}
                width={72}
                className="ring-1 ring-border"
              />
              <div className="min-w-0 flex-1">
                <div className="text-prose-sm text-ink-primary truncate">
                  {v.original_filename}
                </div>
                <div className="text-prose-xs text-ink-tertiary font-tabular">
                  {formatFrameLabel(w.start_frame)} → {formatFrameLabel(w.end_frame)}{" "}
                  · Δ{Math.round(w.mean_distance)}
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Open in Review"
                tip="Open in Review"
                onClick={() =>
                  navigate(
                    `/incidents/${incidentId}/videos/${w.video_id}?seek=${w.start_frame}`,
                  )
                }
              >
                <Eye size={12} />
              </Button>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-col gap-2">
        <Button
          variant="primary"
          onClick={onMultiAngle}
          aria-label="Watch this scene as multi-angle"
        >
          <Play size={14} /> Watch as multi-angle
        </Button>
        <Button
          variant="secondary"
          onClick={onSaveSync}
          disabled={savingSync}
          aria-label="Save matching scene as sync group"
        >
          {savingSync ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <Users size={14} />
          )}
          Save as sync group
        </Button>
        {assemblies.length === 0 ? (
          <Button
            variant="secondary"
            onClick={async () => {
              setCreatingAssembly(true);
              try {
                const a = await createAssembly.mutateAsync({});
                navigate(`/incidents/${incidentId}/assemblies/${a.id}`);
              } finally {
                setCreatingAssembly(false);
              }
            }}
            disabled={creatingAssembly}
            aria-label="Create a new assembly"
          >
            {creatingAssembly ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Layers size={14} />
            )}
            Create an assembly to send this scene to
          </Button>
        ) : (
          <Button
            variant="secondary"
            onClick={() => setShowAssemblyPicker((v) => !v)}
            aria-label="Send matching scene to assembly"
          >
            <Layers size={14} />
            Send scene to assembly…
          </Button>
        )}
        {showAssemblyPicker && (
          <AssemblyPicker
            incidentId={incidentId}
            moment={moment}
            assemblies={assemblies}
            onClose={() => setShowAssemblyPicker(false)}
          />
        )}
      </div>
    </div>
  );
}

function AssemblyPicker({
  incidentId,
  moment,
  assemblies,
  onClose,
}: {
  incidentId: string;
  moment: Moment;
  assemblies: AssemblyRead[];
  onClose: () => void;
}) {
  const navigate = useNavigate();
  return (
    <div className="rounded-md border border-border bg-card overflow-hidden">
      {assemblies.map((a) => (
        <AssemblyAddRow
          key={a.id}
          assembly={a}
          moment={moment}
          onDone={() => {
            onClose();
            navigate(`/incidents/${incidentId}/assemblies/${a.id}`);
          }}
        />
      ))}
    </div>
  );
}

function AssemblyAddRow({
  assembly,
  moment,
  onDone,
}: {
  assembly: AssemblyRead;
  moment: Moment;
  onDone: () => void;
}) {
  const add = useAddAssemblySegment(assembly.id);
  const [busy, setBusy] = useState(false);

  const onAdd = async () => {
    setBusy(true);
    try {
      // Stack each witness on the next available track, all sharing the same
      // sequence_start_frame so the angles align at the cut. Math lives in
      // `segmentsForMatchingScene` so it's testable in isolation.
      const segments = segmentsForMatchingScene(moment, assembly);
      for (const segment of segments) {
        await add.mutateAsync(segment);
      }
      onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={onAdd}
      disabled={busy}
      className={cn(
        "w-full flex items-center gap-3 px-3 py-2 text-left",
        "border-b border-border last:border-b-0",
        "text-prose-sm text-ink-secondary hover:text-ink-primary hover:bg-page",
        "disabled:opacity-60",
      )}
    >
      <Layers size={12} className="text-ink-tertiary" />
      <span className="flex-1 truncate">{assembly.name || "Untitled"}</span>
      <span className="text-prose-xs text-ink-tertiary font-tabular">
        {assembly.segments.length} clips
      </span>
      {busy && <Loader2 size={12} className="animate-spin" />}
    </button>
  );
}
