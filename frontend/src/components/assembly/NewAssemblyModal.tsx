/**
 * Modal for creating a new (empty) assembly. Mounted from `AssembliesSection`
 * on the workspace activity rail and from `ComposeIndex` as one of the
 * quick-start options. Lives in its own file so both callers can mount it
 * without round-tripping through the section component.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { Button } from "@/components/Button";
import { Field, TextInput } from "@/components/Field";
import { Modal } from "@/components/Modal";
import { useCreateAssembly } from "@/lib/queries";

export const COMMON_RATES: Array<{ label: string; fps: number; ntsc: boolean }> = [
  { label: "23.976 (ntsc)", fps: 24, ntsc: true },
  { label: "24", fps: 24, ntsc: false },
  { label: "25", fps: 25, ntsc: false },
  { label: "29.97 (ntsc)", fps: 30, ntsc: true },
  { label: "30", fps: 30, ntsc: false },
  { label: "50", fps: 50, ntsc: false },
  { label: "59.94 (ntsc)", fps: 60, ntsc: true },
  { label: "60", fps: 60, ntsc: false },
];

interface NewAssemblyModalProps {
  incidentId: string;
  open: boolean;
  onOpenChange: (b: boolean) => void;
  /** When set, navigate to the new assembly's Compose page after create. */
  navigateOnCreate?: boolean;
}

export function NewAssemblyModal({
  incidentId,
  open,
  onOpenChange,
  navigateOnCreate = false,
}: NewAssemblyModalProps) {
  const navigate = useNavigate();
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
      onSuccess: (created) => {
        setName("");
        setRateIdx("");
        onOpenChange(false);
        if (navigateOnCreate) {
          navigate(`/incidents/${incidentId}/assemblies/${created.id}`);
        }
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
