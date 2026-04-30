/**
 * ComposeIndex — landing page for the Compose mode when there's no specific
 * assembly to open (or when the investigator just clicked the Compose tab on
 * an incident with zero assemblies).
 *
 * Two jobs at once:
 *   1. Make clear that **composing is optional** — Premiere export already
 *      includes every video with markers as annotations, so the investigator
 *      can skip straight to Deliver.
 *   2. Offer high-leverage starting points for those who do want to compose:
 *      a flat draft cut from every segment marker, a multi-track draft from
 *      a matching scene, an empty assembly to start from scratch, plus the
 *      list of any existing assemblies.
 */
import { useMemo, useState } from "react";
import { useNavigate, useOutletContext } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  Layers,
  Loader2,
  Plus,
  Send,
  Sparkles,
  Users,
} from "lucide-react";

import { AssembliesSection } from "@/components/assembly/AssembliesSection";
import { NewAssemblyModal } from "@/components/assembly/NewAssemblyModal";
import { Button } from "@/components/Button";
import {
  useAssemblies,
  useCreateAssembly,
  useIncidentAllMarkers,
  useIncidentSceneMatches,
} from "@/lib/queries";
import { computeMoments } from "@/lib/moments";
import { draftCutFromMarkers, segmentsForMatchingScene } from "@/lib/assembly";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { api } from "@/lib/api";
import { formatTimecode } from "@/util/frames";
import type { WorkspaceContext } from "@/components/workspace/WorkspaceLayout";
import type {
  AssemblyRead,
  AssemblySegmentRead,
} from "@/lib/types";
import { cn } from "@/lib/cn";

export default function ComposeIndex() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { incident } = useOutletContext<WorkspaceContext>();
  const incidentId = incident.id;

  const { data: assemblies = [] } = useAssemblies(incidentId);
  const { data: markers = [] } = useIncidentAllMarkers(incidentId);
  const threshold = useCaseBoardSelection((s) => s.threshold);
  const { data: scene } = useIncidentSceneMatches(incidentId, threshold);
  const moments = useMemo(
    () => (scene ? computeMoments(scene) : []),
    [scene],
  );

  const segmentMarkers = useMemo(
    () =>
      markers.filter(
        (m) => m.kind === "segment" && m.end_frame != null,
      ),
    [markers],
  );
  const segmentMarkerCount = segmentMarkers.length;

  // Top moment by witness count is the representative for "draft from a
  // scene" — the same ranking `MomentsList` uses on the Case Board.
  const topMoment = useMemo(() => {
    if (moments.length === 0) return null;
    return [...moments].sort(
      (a, b) =>
        b.witness_count - a.witness_count ||
        b.mean_similarity - a.mean_similarity,
    )[0];
  }, [moments]);

  const [showNewModal, setShowNewModal] = useState(false);
  const [busy, setBusy] = useState<null | "markers" | "scene">(null);

  const createAssembly = useCreateAssembly(incidentId);

  async function onDraftFromMarkers() {
    if (segmentMarkerCount === 0) return;
    setBusy("markers");
    try {
      const assemblyId = await draftCutFromMarkers(
        qc,
        incidentId,
        segmentMarkers,
      );
      navigate(`/incidents/${incidentId}/assemblies/${assemblyId}`);
    } finally {
      setBusy(null);
    }
  }

  async function onDraftFromScene() {
    if (!topMoment) return;
    setBusy("scene");
    try {
      // Empty-assembly placement so segments line up at sequence frame 0.
      const placeholder: AssemblyRead = {
        id: "draft",
        incident_id: incidentId,
        name: "",
        frame_rate: 30,
        ntsc: false,
        created_at: "",
        segments: [],
      };
      const segments = segmentsForMatchingScene(topMoment, placeholder);
      const created = await createAssembly.mutateAsync({
        name: `Scene · ${formatTimecode(topMoment.representative_seconds)}`,
      });
      for (const seg of segments) {
        await api.post<AssemblySegmentRead>(
          `/api/assemblies/${created.id}/segments`,
          seg,
        );
      }
      qc.invalidateQueries({ queryKey: ["assembly", created.id] });
      qc.invalidateQueries({ queryKey: ["incident", incidentId, "assemblies"] });
      navigate(`/incidents/${incidentId}/assemblies/${created.id}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-2xl w-full mx-auto px-6 py-8">
        <header className="mb-6">
          <h1 className="text-prose-xl font-medium flex items-center gap-2">
            <Layers size={18} className="text-ink-tertiary" />
            Compose
          </h1>
          <p className="text-prose-sm text-ink-secondary mt-2 leading-relaxed">
            Composing is <span className="text-ink-primary">optional</span>. If
            you skip this, your Premiere export still includes every source
            video — your markers come through as Premiere marker annotations.
            Compose only when you want to arrange clips into a pre-built
            multi-track cut.
          </p>
          <div className="mt-3">
            <Button
              variant="ghost"
              onClick={() => navigate(`/incidents/${incidentId}/deliver`)}
            >
              <Send size={14} />
              Skip — go to Deliver
            </Button>
          </div>
        </header>

        <section className="mb-8">
          <h2 className="text-prose-xs uppercase tracking-wider text-ink-secondary mb-3">
            Start a cut
          </h2>
          <div className="grid grid-cols-1 gap-2">
            <QuickStartCard
              Icon={Sparkles}
              title={
                segmentMarkerCount > 0
                  ? `Draft a cut from ${segmentMarkerCount} segment marker${segmentMarkerCount === 1 ? "" : "s"}`
                  : "Draft a cut from your segment markers"
              }
              body={
                segmentMarkerCount > 0
                  ? "One clip per segment marker, sequenced back-to-back on a single track. You can rearrange or trim once it's open."
                  : "Mark some segments first (I/O in Mark mode), then come back here for a one-click first draft."
              }
              accent
              disabled={segmentMarkerCount === 0 || busy !== null}
              busy={busy === "markers"}
              onClick={onDraftFromMarkers}
            />
            {topMoment && (
              <QuickStartCard
                Icon={Users}
                title={`Draft a cut from a matching scene (${topMoment.witness_count} cameras)`}
                body={`Stacks each witnessing camera on its own track at ${formatTimecode(topMoment.representative_seconds)}. Use this when you've found a moment captured by multiple angles.`}
                disabled={busy !== null}
                busy={busy === "scene"}
                onClick={onDraftFromScene}
              />
            )}
            <QuickStartCard
              Icon={Plus}
              title="Start an empty assembly"
              body="Open a blank multi-track timeline. Drag clips in from the source palette."
              disabled={busy !== null}
              onClick={() => setShowNewModal(true)}
            />
          </div>
        </section>

        {assemblies.length > 0 && (
          <section className="mb-8">
            <AssembliesSection incidentId={incidentId} />
          </section>
        )}
      </div>

      <NewAssemblyModal
        incidentId={incidentId}
        open={showNewModal}
        onOpenChange={setShowNewModal}
        navigateOnCreate
      />
    </div>
  );
}

function QuickStartCard({
  Icon,
  title,
  body,
  onClick,
  disabled,
  busy,
  accent,
}: {
  Icon: typeof Layers;
  title: string;
  body: string;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "group text-left rounded-md border p-4 flex items-start gap-3 transition-colors",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        accent
          ? "border-accent/40 bg-accent/[0.04] hover:border-accent hover:bg-accent/[0.08]"
          : "border-border bg-card/40 hover:border-ink-tertiary hover:bg-card/60",
        disabled && "opacity-60 cursor-not-allowed hover:border-border hover:bg-card/40",
      )}
    >
      <span
        className={cn(
          "shrink-0 mt-0.5",
          accent ? "text-accent" : "text-ink-tertiary",
        )}
      >
        {busy ? <Loader2 size={16} className="animate-spin" /> : <Icon size={16} />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-prose-sm text-ink-primary font-medium">{title}</div>
        <div className="text-prose-xs text-ink-tertiary mt-1 leading-relaxed">{body}</div>
      </div>
    </button>
  );
}
