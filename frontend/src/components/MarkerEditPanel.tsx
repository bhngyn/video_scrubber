/**
 * Right rail editor for the currently-selected marker. Autosaves on blur.
 */
import { useEffect, useState } from "react";
import { Trash2, X } from "lucide-react";

import { Button } from "@/components/Button";
import { AutosaveIndicator } from "@/components/AutosaveIndicator";
import { Field, TextArea, TextInput } from "@/components/Field";
import { useAutosave } from "@/hooks/useAutosave";
import { useDeleteMarker, useMarkerCategories, useUpdateMarker } from "@/lib/queries";
import { resolveCategory, type MarkerRead } from "@/lib/types";
import { formatFrameLabel, formatTimecode, frameToTime } from "@/util/frames";
import { useMarkerSelection } from "@/store/markers";

interface Props {
  videoId: string;
  fps: number;
  markers: MarkerRead[];
}

export function MarkerEditPanel({ videoId, fps, markers }: Props) {
  const selectedId = useMarkerSelection((s) => s.selectedId);
  const setSelected = useMarkerSelection((s) => s.setSelected);
  const update = useUpdateMarker(videoId);
  const del = useDeleteMarker(videoId);
  const { data: categories } = useMarkerCategories();

  const marker = selectedId ? markers.find((m) => m.id === selectedId) ?? null : null;

  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("amber");
  const [startFrame, setStartFrame] = useState<string>("");
  const [endFrame, setEndFrame] = useState<string>("");

  useEffect(() => {
    if (!marker) return;
    setLabel(marker.label);
    setDescription(marker.description);
    setCategory(marker.category);
    setStartFrame(String(marker.start_frame));
    setEndFrame(marker.end_frame == null ? "" : String(marker.end_frame));
  }, [marker?.id]);

  const labelSave = useAutosave({
    value: label,
    initial: marker?.label ?? "",
    save: async (v) => marker && update.mutateAsync({ id: marker.id, patch: { label: v } }),
    flushOnUnmount: true,
  });
  const descSave = useAutosave({
    value: description,
    initial: marker?.description ?? "",
    save: async (v) => marker && update.mutateAsync({ id: marker.id, patch: { description: v } }),
    flushOnUnmount: true,
  });
  const catSave = useAutosave({
    value: category,
    initial: marker?.category ?? "amber",
    save: async (v) => {
      if (!marker) return;
      const resolved = resolveCategory(v, categories);
      await update.mutateAsync({
        id: marker.id,
        patch: { category: v, color: resolved.color },
      });
    },
    flushOnUnmount: true,
  });

  if (!marker) {
    return (
      <aside className="w-[320px] border-l border-border bg-panel p-4 text-sm text-ink-tertiary">
        Select a marker to edit, or press <kbd>M</kbd> at the playhead to drop one.
      </aside>
    );
  }

  function commitFrameField(field: "start" | "end") {
    if (!marker) return;
    const raw = field === "start" ? startFrame : endFrame;
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 0) return;
    const seconds = frameToTime(n, fps);
    if (field === "start") {
      update.mutate({ id: marker.id, patch: { start_frame: n, start_seconds: seconds } });
    } else {
      update.mutate({ id: marker.id, patch: { end_frame: n, end_seconds: seconds } });
    }
  }

  const palette = resolveCategory(marker.category, categories);
  const aggregate =
    [labelSave, descSave, catSave].find((s) => s.state === "error")?.state ??
    [labelSave, descSave, catSave].find((s) => s.state === "saving")?.state ??
    [labelSave, descSave, catSave].find((s) => s.state === "saved")?.state ??
    "idle";

  return (
    <aside
      className="w-[320px] border-l border-border bg-panel flex flex-col overflow-y-auto"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          (e.target as HTMLElement | null)?.blur?.();
          setSelected(null);
        }
      }}
    >
      <header className="px-3 py-2 border-b border-border flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span
            className="inline-block w-3 h-3 rounded-full"
            style={{ background: palette.color }}
          />
          <span className="text-xs uppercase tracking-wider text-ink-secondary">
            {marker.kind === "segment" ? "Segment marker" : "Point marker"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <AutosaveIndicator state={aggregate} />
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="text-ink-tertiary hover:text-ink-primary p-1 -m-1"
            aria-label="Close marker editor"
            title="Close (Esc)"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      <div className="px-3 py-3 space-y-3">
        <Field label="Label">
          <TextInput
            autoFocus
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="What's happening here?"
          />
        </Field>

        <Field label="Description" hint="Free-form notes; saved on pause.">
          <TextArea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={4}
          />
        </Field>

        <Field label="Category">
          <div className="flex flex-wrap gap-1.5">
            {(categories ?? []).map((p) => (
              <button
                key={p.slug}
                onClick={() => setCategory(p.slug)}
                className={
                  "h-6 w-6 rounded-full border-2 transition-transform " +
                  (category === p.slug
                    ? "border-ink-primary scale-110"
                    : "border-transparent hover:scale-105")
                }
                style={{ background: p.color }}
                title={p.label}
              />
            ))}
          </div>
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Start frame">
            <TextInput
              value={startFrame}
              onChange={(e) => setStartFrame(e.target.value)}
              onBlur={() => commitFrameField("start")}
              className="font-mono"
            />
          </Field>
          {marker.kind === "segment" && (
            <Field label="End frame">
              <TextInput
                value={endFrame}
                onChange={(e) => setEndFrame(e.target.value)}
                onBlur={() => commitFrameField("end")}
                className="font-mono"
              />
            </Field>
          )}
        </div>

        <div className="text-xs font-mono text-ink-tertiary space-y-0.5">
          <div>
            start <span className="text-ink-secondary">{formatTimecode(marker.start_seconds)}</span>{" "}
            <span className="text-ink-secondary">{formatFrameLabel(marker.start_frame)}</span>
          </div>
          {marker.kind === "segment" && marker.end_seconds != null && marker.end_frame != null && (
            <div>
              end <span className="text-ink-secondary">{formatTimecode(marker.end_seconds)}</span>{" "}
              <span className="text-ink-secondary">{formatFrameLabel(marker.end_frame)}</span>
            </div>
          )}
        </div>
      </div>

      <div className="mt-auto px-3 py-2 border-t border-border flex justify-between items-center">
        <span className="text-[10px] font-mono text-ink-tertiary truncate" title={marker.id}>
          {marker.id.slice(0, 8)}…
        </span>
        <Button
          variant="danger"
          size="sm"
          onClick={async () => {
            await del.mutateAsync(marker.id);
            setSelected(null);
          }}
        >
          <Trash2 size={12} /> Delete
        </Button>
      </div>
    </aside>
  );
}
