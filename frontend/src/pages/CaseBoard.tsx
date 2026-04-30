/**
 * Case Board — the home of an incident.
 *
 * The investigator's job here is multi-camera scene matching: find shots
 * that resemble each other across cameras, align them, and compose the
 * cut. The page leans into that:
 *
 *   Left (~70%): three tabs — Timeline / Scenes / Markers. Timeline shows
 *   every camera as a lane; Scenes is the phash-cluster list of matching
 *   shots; Markers is every marker in the incident. A persistent
 *   "Suggested matching scene" banner sits above the tabs whenever an
 *   auto-syncable cluster is available — promoted out of the rail so it
 *   doesn't hide on selection.
 *
 *   Right (~30%): the activity rail. When a matching scene, marker, or
 *   video is selected on the left, the rail becomes that thing's
 *   inspector. Otherwise it shows the rail-at-rest stack (Videos, Sync
 *   groups, Assemblies, Duplicates).
 *
 * The phash similarity threshold lives in the workspace header so it's
 * always reachable — it's the primary control for "loose vs strict"
 * scene matching, and it drives every consumer (timeline marks, scenes
 * list, suggested-scene banner, inspectors).
 *
 * Selection state lives in `useCaseBoardSelection` so switching tabs
 * doesn't lose context. The MultiAnglePlayer is mounted at the page level
 * so any inspector can summon it without hoisting state up.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ChevronLeft,
  Clock,
  Download,
  Film,
  MapPin,
  Sparkles,
  Trash2,
  Video as VideoIcon,
} from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { AutosaveIndicator } from "@/components/AutosaveIndicator";
import { Button } from "@/components/Button";
import { Field, TextArea } from "@/components/Field";
import { Modal } from "@/components/Modal";
import { MasterTimeline } from "@/components/caseboard/MasterTimeline";
import { MomentsList } from "@/components/caseboard/MomentsList";
import { AllMarkersTable } from "@/components/caseboard/AllMarkersTable";
import { MarkerInspector } from "@/components/caseboard/MarkerInspector";
import { MomentInspector } from "@/components/caseboard/MomentInspector";
import { VideoInspector } from "@/components/caseboard/VideoInspector";
import { RailAtRest } from "@/components/caseboard/RailAtRest";
import { SuggestedSyncCard } from "@/components/caseboard/SuggestedSyncCard";
import { ThresholdChip } from "@/components/caseboard/ThresholdChip";
import { MultiAnglePlayer } from "@/components/MultiAnglePlayer";
import { useAutosave } from "@/hooks/useAutosave";
import {
  useAssemblies,
  useDeleteIncident,
  useIncident,
  useIncidentAllMarkers,
  useIncidentJobsLive,
  useIncidentSceneMatches,
  useIncidentVideos,
  useJobsByVideo,
  useMarkerCategories,
  useSyncGroups,
  useUpdateIncident,
} from "@/lib/queries";
import { computeMoments, type Moment } from "@/lib/moments";
import { useCaseBoardSelection, type CaseBoardTab } from "@/store/caseBoardSelection";
import { shortDate } from "@/lib/format";
import { cn } from "@/lib/cn";

export default function CaseBoard() {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: incident, isLoading, isError, error } = useIncident(id);
  const update = useUpdateIncident(id);
  const del = useDeleteIncident();

  // One SSE for the whole incident — fans into per-video job caches that
  // every dependent query (videos, MasterTimeline lane fills) reads from.
  useIncidentJobsLive(id);

  const tab = useCaseBoardSelection((s) => s.tab);
  const setTab = useCaseBoardSelection((s) => s.setTab);
  const selectedMomentId = useCaseBoardSelection((s) => s.selectedMomentId);
  const selectedMarkerId = useCaseBoardSelection((s) => s.selectedMarkerId);
  const selectedVideoId = useCaseBoardSelection((s) => s.selectedVideoId);
  const multiAngleMomentId = useCaseBoardSelection((s) => s.multiAngleMomentId);
  const closeMultiAngle = useCaseBoardSelection((s) => s.closeMultiAngle);
  const threshold = useCaseBoardSelection((s) => s.threshold);

  const { data: videos = [] } = useIncidentVideos(id);
  const { data: markers = [] } = useIncidentAllMarkers(id);
  const { data: assemblies = [] } = useAssemblies(id);
  const { data: syncGroups = [] } = useSyncGroups(id);
  const { data: categories } = useMarkerCategories();
  const { data: scene } = useIncidentSceneMatches(id, threshold);

  const moments = useMemo<Moment[]>(
    () => (scene ? computeMoments(scene) : []),
    [scene],
  );

  const videoIds = useMemo(() => videos.map((v) => v.id), [videos]);
  const jobsByVideo = useJobsByVideo(videoIds);

  const selectedMoment = useMemo<Moment | null>(
    () => moments.find((m) => m.id === selectedMomentId) ?? null,
    [moments, selectedMomentId],
  );
  const selectedMarker = useMemo(
    () => markers.find((m) => m.id === selectedMarkerId) ?? null,
    [markers, selectedMarkerId],
  );

  // Inline-editable fields — same autosave pattern as before.
  const [name, setName] = useState("");
  const [caseNumber, setCaseNumber] = useState("");
  const [investigator, setInvestigator] = useState("");
  const [notes, setNotes] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);

  const lastIncidentId = useRef<string | null>(null);
  useEffect(() => {
    if (!incident) return;
    if (lastIncidentId.current === incident.id) return;
    lastIncidentId.current = incident.id;
    setName(incident.name);
    setCaseNumber(incident.case_number);
    setInvestigator(incident.investigator);
    setNotes(incident.notes);
  }, [incident]);

  const nameSave = useAutosave({
    value: name,
    initial: incident?.name ?? "",
    save: async (v) => v.trim() && update.mutateAsync({ name: v.trim() }),
  });
  const caseSave = useAutosave({
    value: caseNumber,
    initial: incident?.case_number ?? "",
    save: (v) => update.mutateAsync({ case_number: v }),
  });
  const investigatorSave = useAutosave({
    value: investigator,
    initial: incident?.investigator ?? "",
    save: (v) => update.mutateAsync({ investigator: v }),
  });
  const notesSave = useAutosave({
    value: notes,
    initial: incident?.notes ?? "",
    save: (v) => update.mutateAsync({ notes: v }),
  });
  const saveStates = [nameSave, caseSave, investigatorSave, notesSave];
  const aggregate =
    saveStates.find((s) => s.state === "error")?.state ??
    saveStates.find((s) => s.state === "saving")?.state ??
    saveStates.find((s) => s.state === "saved")?.state ??
    "idle";
  const aggregateError = saveStates.find((s) => s.state === "error")?.error;

  if (isLoading) {
    return (
      <AppShell>
        <div className="max-w-4xl w-full mx-auto px-6 py-8 text-prose-sm text-ink-tertiary">
          Loading…
        </div>
      </AppShell>
    );
  }
  if (isError || !incident) {
    return (
      <AppShell>
        <div className="max-w-4xl w-full mx-auto px-6 py-8">
          <Link
            to="/"
            className="text-prose-sm text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1 mb-3"
          >
            <ChevronLeft size={14} /> Incidents
          </Link>
          <div className="rounded-md border border-status-failed/40 bg-status-failed/10 p-4 text-prose-sm text-status-failed">
            {error instanceof Error ? error.message : "Incident not found"}
          </div>
        </div>
      </AppShell>
    );
  }

  const counts = {
    videos: videos.length,
    markers: markers.length,
    scenes: moments.length,
    assemblies: assemblies.length,
  };

  return (
    <AppShell
      rightSlot={
        <div className="flex items-center gap-3">
          <ThresholdChip />
          <AutosaveIndicator state={aggregate} errorMessage={aggregateError} />
        </div>
      }
    >
      <div className="flex-1 grid grid-cols-[1fr_360px] gap-6 px-6 py-5 min-h-0">
        {/* Left column: header + tabs + tab body */}
        <div className="flex flex-col min-w-0 min-h-0">
          <Link
            to="/"
            className="text-prose-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1 mb-2"
          >
            <ChevronLeft size={12} /> Incidents
          </Link>
          <div className="flex items-baseline gap-3">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Untitled incident"
              className="text-prose-xl font-medium bg-transparent focus:outline-none border-b border-transparent focus:border-border min-w-0 flex-1"
            />
            <span className="text-prose-xs text-ink-tertiary font-tabular">
              {shortDate(incident.created_at)}
            </span>
          </div>
          <div className="mt-1.5 flex items-center gap-3 text-prose-xs text-ink-tertiary">
            <InlineMeta
              label="Case"
              value={caseNumber}
              onChange={setCaseNumber}
              placeholder="—"
              mono
            />
            <span className="text-ink-tertiary/50">·</span>
            <InlineMeta
              label="Investigator"
              value={investigator}
              onChange={setInvestigator}
              placeholder="—"
            />
            <span className="text-ink-tertiary/50">·</span>
            <CountBar counts={counts} />
          </div>

          {/* Persistent "Suggested matching scene" banner — promoted out of
              the rail-at-rest so it stays visible even when an inspector is
              showing on the right. Self-hides when no auto-sync candidate
              exists at the current threshold. */}
          <div className="mt-3">
            <SuggestedSyncCard incidentId={incident.id} />
          </div>

          <Tabs value={tab} onChange={setTab} counts={counts} />

          {/* Tab body fills the rest of the column, scrollable */}
          <div className="mt-2 flex-1 min-h-0 overflow-hidden rounded-md border border-border bg-page">
            {tab === "timeline" && (
              <div className="h-full overflow-y-auto p-3">
                <MasterTimeline
                  incidentId={incident.id}
                  videos={videos}
                  syncGroups={syncGroups}
                  jobsByVideo={jobsByVideo}
                  markers={markers}
                  moments={moments}
                  categories={categories}
                />
              </div>
            )}
            {tab === "scenes" && <MomentsList incidentId={incident.id} />}
            {tab === "markers" && <AllMarkersTable incidentId={incident.id} />}
          </div>

          <button
            type="button"
            onClick={() => setNotesOpen(true)}
            className="mt-2 self-start text-prose-xs text-ink-tertiary hover:text-ink-primary"
          >
            Notes…
          </button>
        </div>

        {/* Right column: activity rail */}
        <aside className="flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto pr-1">
            {selectedMoment ? (
              <MomentInspector
                incidentId={incident.id}
                moment={selectedMoment}
              />
            ) : selectedMarker ? (
              <MarkerInspector
                key={selectedMarker.id}
                incidentId={incident.id}
                marker={selectedMarker}
              />
            ) : selectedVideoId ? (
              <VideoInspector
                incidentId={incident.id}
                videoId={selectedVideoId}
              />
            ) : (
              <RailAtRest
                incidentId={incident.id}
                jobsByVideo={jobsByVideo}
              />
            )}
          </div>
          <footer className="mt-3 pt-3 border-t border-border flex items-center justify-between gap-2">
            <Button
              size="sm"
              variant="danger"
              onClick={() => setConfirmingDelete(true)}
              aria-label="Delete incident"
              tip="Delete incident"
            >
              <Trash2 size={12} />
              Delete
            </Button>
            <Link
              to={`/incidents/${incident.id}/deliver`}
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded text-prose-xs font-medium bg-accent text-page hover:bg-accent/90 transition-colors"
            >
              <Download size={12} /> Deliver
            </Link>
          </footer>
        </aside>
      </div>

      <Modal
        open={notesOpen}
        onOpenChange={setNotesOpen}
        title="Notes"
        description="Background, links, observations. Saved on each pause."
      >
        <Field label="Notes">
          <TextArea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={10}
            placeholder="Anything worth remembering."
          />
        </Field>
      </Modal>

      <Modal
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title="Delete this incident?"
        description="This permanently removes the incident, its videos, markers, and derived assets. Originals on disk are not touched."
      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={() => setConfirmingDelete(false)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={del.isPending}
            onClick={async () => {
              await del.mutateAsync(id);
              navigate("/");
            }}
          >
            {del.isPending ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </Modal>

      <MultiAnglePlayer
        open={Boolean(multiAngleMomentId)}
        onClose={closeMultiAngle}
        incidentId={incident.id}
        moment={
          moments.find((m) => m.id === multiAngleMomentId) ??
          moments.find((m) => m.id === selectedMomentId) ??
          null
        }
      />
    </AppShell>
  );
}

interface Counts {
  videos: number;
  markers: number;
  scenes: number;
  assemblies: number;
}

function CountBar({
  counts,
  className,
}: {
  counts: Counts;
  className?: string;
}) {
  const items: Array<{ label: string; value: number; Icon: typeof VideoIcon }> = [
    { label: "videos", value: counts.videos, Icon: VideoIcon },
    { label: "markers", value: counts.markers, Icon: MapPin },
    { label: "matching scenes", value: counts.scenes, Icon: Sparkles },
    { label: "assemblies", value: counts.assemblies, Icon: Film },
  ];
  return (
    <div className={cn("flex items-center gap-3 text-prose-xs text-ink-tertiary", className)}>
      {items.map(({ label, value, Icon }, i) => (
        <span key={label} className="inline-flex items-center gap-1.5">
          {i > 0 && <span className="text-ink-tertiary/50">·</span>}
          <Icon size={11} />
          <span className="font-tabular text-ink-primary">{value}</span>
          <span>{label}</span>
        </span>
      ))}
    </div>
  );
}

function InlineMeta({
  label,
  value,
  onChange,
  placeholder,
  mono,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  mono?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="uppercase tracking-wider text-[10px]">{label}</span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={cn(
          "bg-transparent text-ink-primary placeholder-ink-tertiary",
          "focus:outline-none border-b border-transparent focus:border-border",
          "px-0 min-w-[60px] max-w-[180px]",
          mono && "font-mono",
        )}
      />
    </span>
  );
}

function Tabs({
  value,
  onChange,
  counts,
}: {
  value: CaseBoardTab;
  onChange: (t: CaseBoardTab) => void;
  counts: Counts;
}) {
  const items: Array<{ key: CaseBoardTab; label: string; count: number; Icon: typeof Clock }> = [
    { key: "timeline", label: "Timeline", count: counts.videos, Icon: Clock },
    { key: "scenes", label: "Scenes", count: counts.scenes, Icon: Sparkles },
    { key: "markers", label: "Markers", count: counts.markers, Icon: MapPin },
  ];
  return (
    <div className="mt-4 flex items-center gap-1 border-b border-border" role="tablist">
      {items.map((it) => {
        const active = value === it.key;
        return (
          <button
            key={it.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(it.key)}
            className={cn(
              "inline-flex items-center gap-2 px-3 h-9 -mb-px border-b-2 transition-colors",
              "text-prose-sm",
              active
                ? "border-accent text-ink-primary"
                : "border-transparent text-ink-secondary hover:text-ink-primary",
            )}
          >
            <it.Icon size={12} />
            <span>{it.label}</span>
            <span
              className={cn(
                "font-tabular text-prose-xs",
                active ? "text-ink-secondary" : "text-ink-tertiary",
              )}
            >
              {it.count}
            </span>
          </button>
        );
      })}
    </div>
  );
}

