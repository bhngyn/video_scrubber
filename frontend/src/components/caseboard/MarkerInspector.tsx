/**
 * Activity-rail inspector for a selected marker — used from the Case Board
 * Markers tab, the master-timeline marker dots, and the All-Markers list.
 *
 * Mirrors the per-video `MarkerEditPanel` for the editable fields (label,
 * description, category, start/end), but adds two cross-cutting affordances
 * the per-video panel doesn't have:
 *
 *   - "Add to assembly…" — same picker the MomentInspector exposes; promotes
 *      the marker to an assembly clip on the next available track.
 *   - Surrounding-context: the source video's filename and a sprite thumb
 *     anchored at the marker's start frame, so it reads as a stand-alone card
 *     without needing a player below it.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  Eye,
  Layers,
  Loader2,
  MapPin,
  Plus,
  Trash2,
  X,
} from "lucide-react";

import { Button } from "../Button";
import { CategoryGlyph } from "../CategoryGlyph";
import { SpriteThumbnail } from "../SpriteThumbnail";
import { Field, TextArea, TextInput } from "../Field";
import {
  useAddAssemblySegmentFromMarker,
  useAssemblies,
  useDeleteMarker,
  useIncidentVideos,
  useMarkerCategories,
  useUpdateMarker,
} from "@/lib/queries";
import { useAutosave } from "@/hooks/useAutosave";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import {
  createAssemblyAndAddMarker,
  nextOpenTrack,
  nextSequenceStartFrame,
} from "@/lib/assembly";
import { resolveCategory, type AssemblyRead, type MarkerRead, type VideoRead } from "@/lib/types";
import { formatFrameLabel, formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";

interface MarkerInspectorProps {
  incidentId: string;
  marker: MarkerRead;
}

export function MarkerInspector({ incidentId, marker }: MarkerInspectorProps) {
  const navigate = useNavigate();
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const { data: assemblies = [] } = useAssemblies(incidentId);
  const { data: categories } = useMarkerCategories();
  const update = useUpdateMarker(marker.video_id);
  const del = useDeleteMarker(marker.video_id);

  const video = videos.find((v) => v.id === marker.video_id) as VideoRead | undefined;
  const palette = resolveCategory(marker.category, categories);

  const [label, setLabel] = useState(marker.label);
  const [description, setDescription] = useState(marker.description);
  const [category, setCategory] = useState(marker.category);
  const [showAssemblyPicker, setShowAssemblyPicker] = useState(false);
  const [busy, setBusy] = useState(false);

  // The CaseBoard keys this component on `marker.id`, so a different marker
  // selection unmounts and remounts — `useState(marker.label)` initialises
  // freshly per marker without a reset effect. Combined with `flushOnUnmount`
  // below, that means switching markers fast doesn't drop in-flight drafts.

  useAutosave({
    value: label,
    initial: marker.label,
    flushOnUnmount: true,
    save: (v) => update.mutateAsync({ id: marker.id, patch: { label: v } }),
  });
  useAutosave({
    value: description,
    initial: marker.description,
    flushOnUnmount: true,
    save: (v) => update.mutateAsync({ id: marker.id, patch: { description: v } }),
  });
  // Category is a select so it commits immediately rather than via debounce.
  const onCategory = (slug: string) => {
    setCategory(slug);
    const next = categories?.find((c) => c.slug === slug);
    update.mutate({
      id: marker.id,
      patch: { category: slug, color: next?.color ?? marker.color },
    });
  };

  const onDelete = async () => {
    if (!window.confirm("Delete this marker?")) return;
    setBusy(true);
    try {
      await del.mutateAsync(marker.id);
      useCaseBoardSelection.getState().clearSelection();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 p-4">
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-prose-xs uppercase tracking-wider text-ink-tertiary inline-flex items-center gap-1.5">
            <MapPin size={11} />
            {marker.kind === "segment" ? "Segment marker" : "Point marker"}
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <CategoryGlyph color={palette.color} icon={palette.icon} size="md" />
            <span className="text-prose-xl text-ink-primary truncate min-w-0 flex-1">
              {label || (
                <span className="text-ink-tertiary italic">untitled</span>
              )}
            </span>
          </div>
          <div className="mt-1 text-prose-xs text-ink-tertiary font-tabular">
            {formatTimecode(marker.start_seconds)} ·{" "}
            {formatFrameLabel(marker.start_frame)}
            {marker.kind === "segment" &&
              marker.end_frame != null &&
              marker.end_seconds != null && (
                <>
                  {" → "}
                  {formatTimecode(marker.end_seconds)}
                </>
              )}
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

      {video && (
        <div className="flex items-center gap-2 p-2 rounded-md border border-border bg-card">
          <SpriteThumbnail
            incidentId={incidentId}
            videoId={video.id}
            fps={video.fps ?? 30}
            frame={marker.start_frame}
            width={88}
            className="ring-1 ring-border"
          />
          <div className="min-w-0 flex-1">
            <div className="text-prose-sm text-ink-primary truncate">
              {video.original_filename}
            </div>
            <div className="text-prose-xs text-ink-tertiary font-tabular">
              {Math.round(video.fps ?? 30)} fps · {video.width}×{video.height}
            </div>
          </div>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Open in Review"
            tip="Open in Review"
            onClick={() =>
              navigate(
                `/incidents/${incidentId}/videos/${marker.video_id}?seek=${marker.start_frame}&marker=${marker.id}`,
              )
            }
          >
            <Eye size={12} />
          </Button>
        </div>
      )}

      <Field label="Label">
        <TextInput
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Short, scannable. e.g. 'subject enters frame'"
        />
      </Field>

      <Field label="Description">
        <TextArea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
          placeholder="Anything worth remembering."
        />
      </Field>

      <Field label="Category">
        <div className="grid grid-cols-2 gap-1">
          {(categories ?? []).map((c) => (
            <button
              key={c.slug}
              type="button"
              onClick={() => onCategory(c.slug)}
              className={cn(
                "inline-flex items-center gap-2 px-2 py-1.5 rounded text-prose-sm transition-colors",
                "border focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
                category === c.slug
                  ? "border-accent text-ink-primary bg-accent/10"
                  : "border-border text-ink-secondary hover:text-ink-primary hover:border-ink-tertiary",
              )}
            >
              <CategoryGlyph color={c.color} icon={c.icon} size="sm" />
              <span className="truncate">{c.label}</span>
            </button>
          ))}
        </div>
      </Field>

      <div className="flex flex-col gap-2 pt-2">
        <Button
          variant="secondary"
          onClick={() => setShowAssemblyPicker((v) => !v)}
          disabled={
            marker.kind === "point" /* segments only — single-frame markers can't
            become assembly clips because the assembly clip needs an in/out range */
          }
          aria-label={
            assemblies.length === 0
              ? "Create assembly with this segment"
              : "Add to assembly"
          }
        >
          <Layers size={14} />
          {marker.kind === "point"
            ? "Only segment markers can join an assembly"
            : assemblies.length === 0
            ? "Create assembly with this segment"
            : "Add to assembly…"}
        </Button>
        {showAssemblyPicker && marker.kind === "segment" && (
          <AssemblyPicker
            incidentId={incidentId}
            assemblies={assemblies}
            marker={marker}
            onClose={() => setShowAssemblyPicker(false)}
          />
        )}
        <Button
          variant="danger"
          onClick={onDelete}
          disabled={busy}
          aria-label="Delete marker"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
          Delete
        </Button>
      </div>
    </div>
  );
}

function AssemblyPicker({
  incidentId,
  assemblies,
  marker,
  onClose,
}: {
  incidentId: string;
  assemblies: AssemblyRead[];
  marker: MarkerRead;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);

  const onCreateNew = async () => {
    setCreating(true);
    try {
      const newId = await createAssemblyAndAddMarker(qc, incidentId, marker);
      onClose();
      navigate(`/incidents/${incidentId}/assemblies/${newId}`);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="rounded-md border border-border bg-card overflow-hidden">
      <button
        type="button"
        onClick={onCreateNew}
        disabled={creating}
        className={cn(
          "w-full flex items-center gap-3 px-3 py-2 text-left",
          "border-b border-border",
          "text-prose-sm text-accent hover:bg-page",
          "disabled:opacity-60",
        )}
      >
        {creating ? (
          <Loader2 size={12} className="animate-spin" />
        ) : (
          <Plus size={12} />
        )}
        <span className="flex-1 truncate">Create new assembly with this segment</span>
      </button>
      {assemblies.map((a) => (
        <AssemblyAddRow
          key={a.id}
          assembly={a}
          marker={marker}
          onDone={onClose}
        />
      ))}
    </div>
  );
}

function AssemblyAddRow({
  assembly,
  marker,
  onDone,
}: {
  assembly: AssemblyRead;
  marker: MarkerRead;
  onDone: () => void;
}) {
  const add = useAddAssemblySegmentFromMarker(assembly.id);
  const [busy, setBusy] = useState(false);

  const onAdd = async () => {
    setBusy(true);
    try {
      await add.mutateAsync({
        marker_id: marker.id,
        track_index: nextOpenTrack(assembly),
        sequence_start_frame: nextSequenceStartFrame(assembly),
        label: marker.label || undefined,
      });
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

