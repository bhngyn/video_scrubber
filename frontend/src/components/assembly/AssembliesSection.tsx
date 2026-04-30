/**
 * Assemblies list + creation, shown on the incident detail page below the
 * sync groups section. Each assembly is an ordered set of clip segments
 * across one or more tracks, exportable to Premiere XML.
 */
import { useState } from "react";
import { Link } from "react-router-dom";
import { Film, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/Button";
import { Field, TextInput } from "@/components/Field";
import { Modal } from "@/components/Modal";
import {
  useAssemblies,
  useCreateAssembly,
  useDeleteAssembly,
} from "@/lib/queries";

interface Props {
  incidentId: string;
}

export function AssembliesSection({ incidentId }: Props) {
  const [open, setOpen] = useState(false);
  const { data: assemblies = [] } = useAssemblies(incidentId);
  const del = useDeleteAssembly(incidentId);

  return (
    <section>
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-sm font-medium uppercase tracking-wider text-ink-secondary">
          Assemblies
        </h2>
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          <Plus size={12} />
          New assembly
        </Button>
      </div>

      {assemblies.length === 0 ? (
        <div className="text-xs text-ink-tertiary border border-dashed border-border rounded p-3">
          No assemblies yet. Compose a cut from clips of multiple videos.
        </div>
      ) : (
        <ul className="space-y-2">
          {assemblies.map((a) => (
            <li
              key={a.id}
              className="border border-border rounded bg-panel p-3 flex items-center gap-3"
            >
              <Film size={16} className="text-ink-secondary shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium">
                    {a.name || "Untitled assembly"}
                  </span>
                  <span className="text-xs text-ink-tertiary">
                    {a.segments.length} clips
                    {a.ntsc ? "  · ntsc" : ""}
                    {"  · "}
                    {a.frame_rate.toFixed(2)} fps
                  </span>
                </div>
                <div className="text-xs text-ink-tertiary truncate">
                  {a.segments.length === 0
                    ? "Empty — open to add clips"
                    : `${tracksOf(a.segments)} tracks · ${formatTotalSeconds(a)}`}
                </div>
              </div>
              <Link
                to={`/incidents/${incidentId}/assemblies/${a.id}`}
                className="text-xs text-accent hover:text-accent-dim"
              >
                Open
              </Link>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (window.confirm("Delete this assembly? Segments are removed; source videos are unchanged.")) {
                    del.mutate(a.id);
                  }
                }}
                title="Delete assembly"
              >
                <Trash2 size={12} />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <NewAssemblyModal
        incidentId={incidentId}
        open={open}
        onOpenChange={setOpen}
      />
    </section>
  );
}

function tracksOf(segs: { track_index: number }[]): number {
  return new Set(segs.map((s) => s.track_index)).size;
}

function formatTotalSeconds(a: { frame_rate: number; segments: { sequence_start_frame: number; source_in_frame: number; source_out_frame: number }[] }): string {
  let extent = 0;
  for (const s of a.segments) {
    const dur = s.source_out_frame - s.source_in_frame;
    const end = s.sequence_start_frame + dur;
    if (end > extent) extent = end;
  }
  if (a.frame_rate <= 0) return `${extent}f`;
  return `${(extent / a.frame_rate).toFixed(1)}s`;
}

const COMMON_RATES: Array<{ label: string; fps: number; ntsc: boolean }> = [
  { label: "23.976 (ntsc)", fps: 24, ntsc: true },
  { label: "24", fps: 24, ntsc: false },
  { label: "25", fps: 25, ntsc: false },
  { label: "29.97 (ntsc)", fps: 30, ntsc: true },
  { label: "30", fps: 30, ntsc: false },
  { label: "50", fps: 50, ntsc: false },
  { label: "59.94 (ntsc)", fps: 60, ntsc: true },
  { label: "60", fps: 60, ntsc: false },
];

function NewAssemblyModal({
  incidentId,
  open,
  onOpenChange,
}: {
  incidentId: string;
  open: boolean;
  onOpenChange: (b: boolean) => void;
}) {
  const create = useCreateAssembly(incidentId);
  const [name, setName] = useState("");
  const [rateIdx, setRateIdx] = useState<number | "">(""); // empty = let backend default

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const payload =
      rateIdx === ""
        ? { name }
        : {
            name,
            frame_rate: COMMON_RATES[rateIdx].fps,
            ntsc: COMMON_RATES[rateIdx].ntsc,
          };
    create.mutate(payload, {
      onSuccess: () => {
        setName("");
        setRateIdx("");
        onOpenChange(false);
      },
    });
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="New assembly"
      description="Compose a cut from slices of multiple videos. Drag clips into tracks and export to Premiere."
    >
      <form onSubmit={submit} className="space-y-3">
        <Field label="Name">
          <TextInput
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. final cut, evidence reel"
          />
        </Field>
        <Field
          label="Frame rate"
          hint="Defaults to the first video's rate if blank."
        >
          <select
            className="w-full bg-panel border border-border rounded px-2.5 py-1.5 text-sm text-ink-primary focus:outline-none focus:border-accent-dim transition-colors"
            value={rateIdx}
            onChange={(e) =>
              setRateIdx(e.target.value === "" ? "" : Number(e.target.value))
            }
          >
            <option value="">(use first video's rate)</option>
            {COMMON_RATES.map((r, i) => (
              <option key={r.label} value={i}>
                {r.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" disabled={create.isPending}>
            {create.isPending ? "Creating…" : "Create"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
