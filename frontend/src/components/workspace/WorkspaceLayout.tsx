/**
 * v3 — Investigation Workspace.
 *
 * One layout, five modes (Browse / Mark / Sync / Compose / Deliver) selected
 * by URL. Shared chrome (incident header, count bar, mode strip, threshold
 * chip, multi-angle dock) lives here and stays mounted across mode switches
 * so the investigator never loses their place.
 *
 * The legacy four-page split (CaseBoard / VideoReview / SyncReview /
 * AssemblyBuilder / Deliver) is now nested children that render into
 * `<Outlet />`. The mode strip drives navigation: it's "smart" — clicking
 * Mark jumps to the last video the user touched in this incident, Sync to
 * the last sync group, Compose to the last assembly, with sensible
 * fallbacks when a resource doesn't exist yet.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  Outlet,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import {
  Clock,
  Film,
  Layers,
  MapPin,
  Send,
  Sparkles,
  Trash2,
  Video as VideoIcon,
  Users,
} from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { AutosaveIndicator } from "@/components/AutosaveIndicator";
import { Button } from "@/components/Button";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ThresholdChip } from "@/components/caseboard/ThresholdChip";
import { MultiAnglePlayer } from "@/components/MultiAnglePlayer";
import { Modal } from "@/components/Modal";
import { WorkersBanner } from "@/components/WorkersBanner";
import { useAutosave } from "@/hooks/useAutosave";
import {
  useAssemblies,
  useDeleteIncident,
  useIncident,
  useIncidentAllMarkers,
  useIncidentJobsLive,
  useIncidentSceneMatches,
  useIncidentVideos,
  useSyncGroups,
  useUpdateIncident,
} from "@/lib/queries";
import { computeMoments } from "@/lib/moments";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { useWorkspace, lastForIncident } from "@/store/workspace";
import { shortDate } from "@/lib/format";
import { cn } from "@/lib/cn";
import type { IncidentRead } from "@/lib/types";

export type WorkspaceMode =
  | "browse"
  | "mark"
  | "sync"
  | "compose"
  | "deliver";

export interface WorkspaceContext {
  incident: IncidentRead;
  mode: WorkspaceMode;
}

/** Derive the active mode from the current URL. */
function modeFromPath(pathname: string, incidentId: string): WorkspaceMode {
  const base = `/incidents/${incidentId}`;
  if (pathname === `${base}/deliver`) return "deliver";
  if (pathname.startsWith(`${base}/videos/`)) return "mark";
  if (pathname.startsWith(`${base}/sync-groups/`)) return "sync";
  if (pathname.startsWith(`${base}/assemblies/`)) return "compose";
  if (pathname === `${base}/compose`) return "compose";
  return "browse";
}

export default function WorkspaceLayout() {
  const { id = "" } = useParams<{ id: string }>();
  const location = useLocation();
  const navigate = useNavigate();

  const incidentQuery = useIncident(id);
  const incident = incidentQuery.data;

  // Single SSE multiplex for the whole incident. Stays subscribed across
  // mode switches because the layout is mounted while any mode is active.
  useIncidentJobsLive(id);

  const { data: videos = [] } = useIncidentVideos(id);
  const { data: markers = [] } = useIncidentAllMarkers(id);
  const { data: assemblies = [] } = useAssemblies(id);
  const { data: syncGroups = [] } = useSyncGroups(id);

  // Inline-editable name + case# + investigator, autosaved.
  const update = useUpdateIncident(id);
  const del = useDeleteIncident();
  const [name, setName] = useState("");
  const [caseNumber, setCaseNumber] = useState("");
  const [investigator, setInvestigator] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const lastIncidentId = useRef<string | null>(null);
  useEffect(() => {
    if (!incident) return;
    if (lastIncidentId.current === incident.id) return;
    lastIncidentId.current = incident.id;
    setName(incident.name);
    setCaseNumber(incident.case_number);
    setInvestigator(incident.investigator);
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
  const aggregate =
    [nameSave, caseSave, investigatorSave].find((s) => s.state === "error")
      ?.state ??
    [nameSave, caseSave, investigatorSave].find((s) => s.state === "saving")
      ?.state ??
    [nameSave, caseSave, investigatorSave].find((s) => s.state === "saved")
      ?.state ??
    "idle";
  const aggregateError =
    [nameSave, caseSave, investigatorSave].find((s) => s.state === "error")
      ?.error;

  // Scene-match similarity for the multi-angle dock's representative moment.
  const threshold = useCaseBoardSelection((s) => s.threshold);
  const browseTab = useCaseBoardSelection((s) => s.tab);
  const { data: scene } = useIncidentSceneMatches(id, threshold);
  const moments = useMemo(
    () => (scene ? computeMoments(scene) : []),
    [scene],
  );
  const multiAngleMomentId = useCaseBoardSelection((s) => s.multiAngleMomentId);
  const closeMultiAngle = useCaseBoardSelection((s) => s.closeMultiAngle);
  const selectedMomentId = useCaseBoardSelection((s) => s.selectedMomentId);
  const dockMoment = useMemo(
    () =>
      moments.find((m) => m.id === multiAngleMomentId) ??
      moments.find((m) => m.id === selectedMomentId) ??
      null,
    [moments, multiAngleMomentId, selectedMomentId],
  );

  // Workspace memory — drives the mode strip's smart defaults.
  const lastVideoId = useWorkspace((s) => lastForIncident(s, id).videoId);
  const lastSyncGroupId = useWorkspace((s) => lastForIncident(s, id).syncGroupId);
  const lastAssemblyId = useWorkspace((s) => lastForIncident(s, id).assemblyId);

  const mode = modeFromPath(location.pathname, id);

  // Scene-match threshold is only meaningful where match results are visible:
  // Browse Timeline / Scenes (master-timeline marks, MomentsList), Mark
  // (SceneMatchStrip), Compose (ComposeIndex's "draft from matching scene").
  // The chip's *value* stays global — Command Palette and the multi-angle
  // dock keep reading it transparently — but rendering it on Sync, Deliver,
  // or the Markers/Types tabs implies it controls something there. It doesn't.
  const showThresholdChip =
    mode === "mark" ||
    mode === "compose" ||
    (mode === "browse" && (browseTab === "timeline" || browseTab === "scenes"));

  if (incidentQuery.isLoading) {
    return (
      <AppShell>
        <div className="max-w-4xl w-full mx-auto px-6 py-8 text-prose-sm text-ink-tertiary">
          Loading…
        </div>
      </AppShell>
    );
  }
  if (incidentQuery.isError || !incident) {
    return (
      <AppShell>
        <div className="max-w-4xl w-full mx-auto px-6 py-8">
          <div className="rounded-md border border-status-failed/40 bg-status-failed/10 p-4 text-prose-sm text-status-failed">
            {incidentQuery.error instanceof Error
              ? incidentQuery.error.message
              : "Incident not found"}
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

  // Mode targets — built once, used by the strip. Each click navigates to a
  // sensible default (last-touched / first-available / fallback to Browse).
  const goBrowse = () => navigate(`/incidents/${id}`);
  const goMark = () => {
    const target =
      lastVideoId ?? videos[0]?.id ?? null;
    if (target) navigate(`/incidents/${id}/videos/${target}`);
  };
  const goSync = () => {
    const target =
      lastSyncGroupId ?? syncGroups[0]?.id ?? null;
    if (target) navigate(`/incidents/${id}/sync-groups/${target}`);
  };
  const goCompose = () => {
    // `lastAssemblyId` can dangle if the assembly was deleted from the rail
    // or another tab. Validate against the live list before following it.
    const remembered =
      lastAssemblyId && assemblies.some((a) => a.id === lastAssemblyId)
        ? lastAssemblyId
        : null;
    const target = remembered ?? assemblies[0]?.id ?? null;
    if (target) navigate(`/incidents/${id}/assemblies/${target}`);
    else navigate(`/incidents/${id}/compose`);
  };
  const goDeliver = () => navigate(`/incidents/${id}/deliver`);

  return (
    <AppShell
      rightSlot={
        <div className="flex items-center gap-3">
          {showThresholdChip && <ThresholdChip />}
          <AutosaveIndicator state={aggregate} errorMessage={aggregateError} />
        </div>
      }
    >
      {/* Persistent worker-status warning. Quiet when everything's healthy;
          opens an actionable "how to start it" panel when a required worker
          is missing. Mounted at workspace level so it survives mode switches. */}
      <WorkersBanner />
      {/* Workspace header: name + meta + count bar */}
      <div className="px-4 pt-3 pb-1.5 border-b border-border bg-page">
        <div className="flex items-baseline gap-3">
          <Link
            to="/"
            className="text-prose-xs text-ink-tertiary hover:text-ink-primary"
          >
            Incidents
          </Link>
          <span className="text-ink-tertiary/50 text-prose-xs">/</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Untitled incident"
            className="text-prose-base font-medium bg-transparent focus:outline-none border-b border-transparent focus:border-border min-w-[120px] flex-1 max-w-[480px]"
          />
          <span className="text-prose-xs text-ink-tertiary font-tabular shrink-0">
            {shortDate(incident.created_at)}
          </span>
        </div>
        <div className="mt-1 flex items-center gap-3 text-prose-xs text-ink-tertiary flex-wrap">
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
      </div>

      {/* Mode strip — primary navigation between activities */}
      <div
        role="tablist"
        aria-label="Workspace mode"
        className="flex items-center gap-1 px-4 border-b border-border bg-panel/60"
      >
        <ModeTab
          active={mode === "browse"}
          onClick={goBrowse}
          Icon={Clock}
          label="Browse"
          enabled
        />
        <ModeTab
          active={mode === "mark"}
          onClick={goMark}
          Icon={MapPin}
          label="Mark"
          enabled={videos.length > 0}
          disabledHint={videos.length === 0 ? "No videos yet" : undefined}
        />
        <ModeTab
          active={mode === "sync"}
          onClick={goSync}
          Icon={Users}
          label="Sync"
          enabled={syncGroups.length > 0}
          disabledHint={
            syncGroups.length === 0
              ? "Create a sync group from a matching scene"
              : undefined
          }
        />
        <ModeTab
          active={mode === "compose"}
          onClick={goCompose}
          Icon={Layers}
          label="Compose"
          enabled
        />
        <div className="flex-1" />
        <ModeTab
          active={mode === "deliver"}
          onClick={goDeliver}
          Icon={Send}
          label="Deliver"
          enabled
          accent
        />
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setConfirmingDelete(true)}
          aria-label="Delete incident"
          tip="Delete incident"
        >
          <Trash2 size={12} />
        </Button>
      </div>

      {/* Mode body — wrapped in a per-mode ErrorBoundary so a crash in
          Mark/Sync/Compose stays contained, leaves the workspace chrome
          (header, mode strip, multi-angle dock) intact, and clears when
          the user navigates to another mode. */}
      <div className="flex-1 flex flex-col min-h-0">
        <ErrorBoundary label={`${mode} mode`} resetKey={location.pathname}>
          <Outlet context={{ incident, mode } satisfies WorkspaceContext} />
        </ErrorBoundary>
      </div>

      {/* Persistent multi-angle dock — survives mode switches */}
      <MultiAnglePlayer
        open={Boolean(multiAngleMomentId)}
        onClose={closeMultiAngle}
        incidentId={incident.id}
        moment={dockMoment}
      />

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
    </AppShell>
  );
}

interface Counts {
  videos: number;
  markers: number;
  scenes: number;
  assemblies: number;
}

function CountBar({ counts }: { counts: Counts }) {
  const items: Array<{
    label: string;
    value: number;
    Icon: typeof VideoIcon;
  }> = [
    { label: "videos", value: counts.videos, Icon: VideoIcon },
    { label: "markers", value: counts.markers, Icon: MapPin },
    { label: "matching scenes", value: counts.scenes, Icon: Sparkles },
    { label: "assemblies", value: counts.assemblies, Icon: Film },
  ];
  return (
    <div className="flex items-center gap-3">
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

function ModeTab({
  active,
  onClick,
  Icon,
  label,
  enabled,
  disabledHint,
  accent,
}: {
  active: boolean;
  onClick: () => void;
  Icon: typeof Clock;
  label: string;
  enabled: boolean;
  disabledHint?: string;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-disabled={!enabled}
      title={!enabled ? disabledHint : undefined}
      onClick={enabled ? onClick : undefined}
      className={cn(
        "inline-flex items-center gap-1.5 px-3 h-9 -mb-px border-b-2 transition-colors",
        "text-prose-sm",
        active
          ? accent
            ? "border-accent text-accent"
            : "border-accent text-ink-primary"
          : enabled
          ? "border-transparent text-ink-secondary hover:text-ink-primary"
          : "border-transparent text-ink-tertiary/50 cursor-not-allowed",
        accent && !active && "text-ink-secondary",
      )}
    >
      <Icon size={12} />
      <span>{label}</span>
    </button>
  );
}
