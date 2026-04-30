/**
 * Assembly editor page. Three-pane layout:
 *
 *   left  — source clips palette (videos + segment markers as draggable chips)
 *   main  — multi-track timeline editor
 *   right — selected-clip details panel (slides in when a clip is selected)
 */
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ChevronLeft, ChevronRight, Download, Send, Trash2 } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { TextInput } from "@/components/Field";
import { Modal } from "@/components/Modal";
import { AutosaveIndicator } from "@/components/AutosaveIndicator";
import { AssemblyTimeline } from "@/components/assembly/AssemblyTimeline";
import { SelectedClipPanel } from "@/components/assembly/SelectedClipPanel";
import { SourceClipsPalette } from "@/components/assembly/SourceClipsPalette";
import { useAutosave } from "@/hooks/useAutosave";
import {
  useAssembly,
  useDeleteAssembly,
  useDeleteAssemblySegment,
  useIncidentVideos,
  useUpdateAssembly,
  useUpdateAssemblySegment,
} from "@/lib/queries";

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

function rateLabel(fps: number, ntsc: boolean): string {
  for (const r of COMMON_RATES) {
    if (r.fps === fps && r.ntsc === ntsc) return r.label;
  }
  return `${fps.toFixed(2)}${ntsc ? " (ntsc)" : ""}`;
}

export default function AssemblyBuilder() {
  const navigate = useNavigate();
  const { id: incidentId = "", aid = "" } = useParams<{ id: string; aid: string }>();
  const { data: assembly, isLoading } = useAssembly(aid);
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const update = useUpdateAssembly(aid, incidentId);
  const del = useDeleteAssembly(incidentId);
  const updateSeg = useUpdateAssemblySegment(aid);
  const delSeg = useDeleteAssemblySegment(aid);

  const [name, setName] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);

  useEffect(() => {
    if (assembly) setName(assembly.name);
  }, [assembly?.id]);

  const nameSave = useAutosave({
    value: name,
    initial: assembly?.name ?? "",
    save: async (v) => v.trim() && update.mutateAsync({ name: v.trim() }),
  });

  const videoById = useMemo(
    () => new Map(videos.map((v) => [v.id, v])),
    [videos]
  );

  const selectedSegment = useMemo(() => {
    if (!assembly || !selectedSegmentId) return null;
    return assembly.segments.find((s) => s.id === selectedSegmentId) ?? null;
  }, [assembly, selectedSegmentId]);

  // Keyboard shortcuts that act on the selected clip.
  useEffect(() => {
    if (!assembly) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA"))
        return;
      const seg = selectedSegment;
      if (!seg) return;
      const fps = assembly.frame_rate || 30;
      let step = 1;
      if (e.shiftKey) step = 10;
      if (e.altKey) step = Math.max(1, Math.round(fps));
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const sign = e.key === "ArrowRight" ? 1 : -1;
        const newStart = Math.max(0, seg.sequence_start_frame + sign * step);
        updateSeg.mutate({
          id: seg.id,
          patch: { sequence_start_frame: newStart },
        });
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const sign = e.key === "ArrowDown" ? 1 : -1;
        const newTrack = Math.max(0, seg.track_index + sign);
        updateSeg.mutate({
          id: seg.id,
          patch: { track_index: newTrack },
        });
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (
          window.confirm(
            "Remove this clip from the assembly? The source video is unchanged."
          )
        ) {
          delSeg.mutate(seg.id, { onSuccess: () => setSelectedSegmentId(null) });
        }
      } else if (e.key === "Escape") {
        setSelectedSegmentId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [assembly, selectedSegment, updateSeg, delSeg]);

  if (isLoading || !assembly) {
    return (
      <AppShell>
        <div className="max-w-7xl mx-auto px-6 py-8 text-sm text-ink-tertiary">
          Loading…
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell
      rightSlot={
        <div className="flex items-center gap-3">
          <AutosaveIndicator state={nameSave.state} errorMessage={nameSave.error} />
          <Link
            to={`/incidents/${incidentId}`}
            className="text-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
          >
            <ChevronLeft size={12} /> back to incident
          </Link>
          <Link
            to={`/incidents/${incidentId}/deliver`}
            className="text-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
            title="Run delivery pre-flight and export the full incident"
          >
            <Send size={12} />
            Deliver
            <ChevronRight size={12} />
          </Link>
        </div>
      }
    >
      {/* Header strip */}
      <div className="border-b border-border bg-panel px-3 py-2 flex items-center gap-3">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Untitled assembly"
          className="bg-transparent text-base font-medium focus:outline-none border-b border-transparent focus:border-border pb-0.5"
        />
        <FrameRatePicker
          fps={assembly.frame_rate}
          ntsc={assembly.ntsc}
          onChange={(fps, ntsc) => update.mutate({ frame_rate: fps, ntsc })}
        />
        <span className="text-xs text-ink-tertiary">
          {assembly.segments.length}{" "}
          {assembly.segments.length === 1 ? "clip" : "clips"}
        </span>
        <a
          href={`/api/assemblies/${assembly.id}/export.xml`}
          download
          className="ml-auto inline-flex items-center gap-1.5 h-7 px-2.5 rounded text-xs font-medium bg-accent text-page hover:bg-accent/90"
        >
          <Download size={12} /> Export XML
        </a>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setConfirmingDelete(true)}
          title="Delete assembly"
        >
          <Trash2 size={12} />
        </Button>
      </div>

      {/* Three-pane body */}
      <div
        className="flex"
        style={{ height: "calc(100vh - 48px - 41px)" }}
      >
        <div style={{ width: 280, flexShrink: 0 }} className="overflow-hidden">
          <SourceClipsPalette videos={videos} />
        </div>
        <AssemblyTimeline
          assembly={assembly}
          videos={videos}
          selectedSegmentId={selectedSegmentId}
          onSelectSegment={setSelectedSegmentId}
        />
        {selectedSegment && (
          <SelectedClipPanel
            assembly={assembly}
            segment={selectedSegment}
            video={videoById.get(selectedSegment.video_id)}
            onClose={() => setSelectedSegmentId(null)}
          />
        )}
      </div>

      <Modal
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title="Delete this assembly?"
        description="The cut and its clips are removed. Source videos and markers are unchanged."
      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={() => setConfirmingDelete(false)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={del.isPending}
            onClick={async () => {
              await del.mutateAsync(assembly.id);
              navigate(`/incidents/${incidentId}`);
            }}
          >
            {del.isPending ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </Modal>
    </AppShell>
  );
}

function FrameRatePicker({
  fps,
  ntsc,
  onChange,
}: {
  fps: number;
  ntsc: boolean;
  onChange: (fps: number, ntsc: boolean) => void;
}) {
  const current = rateLabel(fps, ntsc);
  return (
    <select
      value={current}
      onChange={(e) => {
        const r = COMMON_RATES.find((x) => x.label === e.target.value);
        if (r) onChange(r.fps, r.ntsc);
      }}
      className="bg-panel border border-border rounded px-2 py-1 text-xs text-ink-secondary font-mono focus:outline-none focus:border-accent-dim"
      title="Sequence frame rate"
    >
      {!COMMON_RATES.some((r) => r.label === current) && (
        <option value={current}>{current}</option>
      )}
      {COMMON_RATES.map((r) => (
        <option key={r.label} value={r.label}>
          {r.label}
        </option>
      ))}
    </select>
  );
}

// Keep TextInput export referenced so the import isn't pruned during ts-strict.
export { TextInput };
