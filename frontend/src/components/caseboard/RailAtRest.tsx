/**
 * The activity rail's at-rest content. Designed for ~360 px width: compact
 * summaries with one-click affordances that open the full management UI in
 * modals. Avoids cramming `IngestPanel`, `SyncGroupsSection`, and
 * `AssembliesSection` into the rail directly — those were sized for the old
 * 4xl-wide incident detail page.
 *
 * Expected order, top to bottom:
 *   1. Duplicates card — same source uploaded more than once (when present)
 *   2. Videos card     — pending-job count + add button → IngestPanel modal
 *   3. Sync groups card — count + manage button → SyncGroupsSection modal
 *   4. Assemblies card  — count + manage button → AssembliesSection modal
 *
 * Note: the "Suggested matching scene" banner is no longer rendered here —
 * it's been hoisted to the Case Board's main column so it stays visible
 * even when the rail shows an inspector instead of this at-rest stack.
 *
 * Each card is a few lines of dense, interpretable text plus one primary
 * action. Consistent border, padding, and type rhythm so the column reads
 * as a single quiet stack rather than a tower of disparate sections.
 */
import { useMemo, useState } from "react";
import {
  Copy,
  Film,
  FilePlus,
  Layers,
  Loader2,
  Plus,
  Settings as SettingsIcon,
  Users,
  type LucideIcon,
} from "lucide-react";

import { Button } from "@/components/Button";
import { Modal } from "@/components/Modal";
import { IngestPanel } from "@/components/IngestPanel";
import { SyncGroupsSection } from "@/components/SyncGroupsSection";
import { AssembliesSection } from "@/components/assembly/AssembliesSection";
import {
  useAssemblies,
  useIncidentDuplicates,
  useIncidentVideos,
  useSyncGroups,
} from "@/lib/queries";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import type { DuplicateGroup, JobRead } from "@/lib/types";
import { cn } from "@/lib/cn";

interface RailAtRestProps {
  incidentId: string;
  /** Jobs keyed by video id, supplied by the parent (`CaseBoard`). The Map
   *  comes from `useJobsByVideo`, which subscribes to the per-video jobs
   *  query, so this prop changes whenever SSE pushes a new snapshot — the
   *  rail's "All ready" / "N processing" line stays accurate. */
  jobsByVideo: Map<string, JobRead[]>;
}

export function RailAtRest({ incidentId, jobsByVideo }: RailAtRestProps) {
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const { data: syncGroups = [] } = useSyncGroups(incidentId);
  const { data: assemblies = [] } = useAssemblies(incidentId);

  const [openModal, setOpenModal] = useState<
    null | "videos" | "sync" | "assemblies"
  >(null);

  // Aggregate ingest pressure: how many videos still have pending/processing
  // jobs? The user cares about "is anything still cooking?" more than about
  // job counts per kind.
  const pending = useMemo(() => {
    let busy = 0;
    let failed = 0;
    for (const v of videos) {
      const jobs = jobsByVideo.get(v.id) ?? [];
      if (jobs.some((j) => j.status === "failed")) failed++;
      else if (jobs.some((j) => j.status !== "ready")) busy++;
    }
    return { busy, failed };
  }, [videos, jobsByVideo]);

  return (
    <div className="flex flex-col gap-3">
      <DuplicatesCard incidentId={incidentId} />

      <RailCard
        Icon={Film}
        title="Videos"
        count={videos.length}
        onManage={() => setOpenModal("videos")}
        manageLabel="Add or browse"
        ManageIcon={FilePlus}
      >
        {videos.length === 0 ? (
          <span className="text-prose-xs text-ink-tertiary">
            None yet. Drop a clip to begin.
          </span>
        ) : (
          <span className="text-prose-xs text-ink-tertiary">
            {pending.busy > 0 && (
              <span className="inline-flex items-center gap-1 text-status-processing">
                <Loader2 size={10} className="animate-spin" />
                {pending.busy} processing
              </span>
            )}
            {pending.busy > 0 && pending.failed > 0 && " · "}
            {pending.failed > 0 && (
              <span className="text-status-failed">{pending.failed} failed</span>
            )}
            {pending.busy === 0 && pending.failed === 0 && "All ready."}
          </span>
        )}
      </RailCard>

      <RailCard
        Icon={Users}
        title="Sync groups"
        count={syncGroups.length}
        onManage={() => setOpenModal("sync")}
        manageLabel={syncGroups.length === 0 ? "Create" : "Manage"}
        ManageIcon={syncGroups.length === 0 ? Plus : SettingsIcon}
      >
        {syncGroups.length === 0 ? (
          <span className="text-prose-xs text-ink-tertiary">
            Pick 2+ cameras of the same event.
          </span>
        ) : (
          <span className="text-prose-xs text-ink-tertiary truncate">
            {syncGroups
              .map(
                (g) =>
                  `${g.name.trim() || "Untitled"} (${g.members.length})`
              )
              .join(" · ")}
          </span>
        )}
      </RailCard>

      <RailCard
        Icon={Layers}
        title="Assemblies"
        count={assemblies.length}
        onManage={() => setOpenModal("assemblies")}
        manageLabel={assemblies.length === 0 ? "Create" : "Manage"}
        ManageIcon={assemblies.length === 0 ? Plus : SettingsIcon}
      >
        {assemblies.length === 0 ? (
          <span className="text-prose-xs text-ink-tertiary">
            Build a multi-track cut for delivery.
          </span>
        ) : (
          <span className="text-prose-xs text-ink-tertiary truncate">
            {assemblies
              .map(
                (a) =>
                  `${a.name.trim() || "Untitled"} (${a.segments.length} clips)`
              )
              .join(" · ")}
          </span>
        )}
      </RailCard>

      <Modal
        open={openModal === "videos"}
        onOpenChange={(o) => setOpenModal(o ? "videos" : null)}
        title="Videos"
        description="Drop a clip, browse the test-videos folder, or inspect the per-video ingest status."
        className="w-[760px] max-w-[94vw]"
      >
        <div className="max-h-[70vh] overflow-y-auto pr-1">
          <IngestPanel incidentId={incidentId} />
        </div>
      </Modal>

      <Modal
        open={openModal === "sync"}
        onOpenChange={(o) => setOpenModal(o ? "sync" : null)}
        title="Sync groups"
        description="Stack multi-camera clips on a shared timeline."
        className="w-[600px] max-w-[94vw]"
      >
        <SyncGroupsSection incidentId={incidentId} />
      </Modal>

      <Modal
        open={openModal === "assemblies"}
        onOpenChange={(o) => setOpenModal(o ? "assemblies" : null)}
        title="Assemblies"
        description="Multi-track non-destructive cuts; export as Premiere XML."
        className="w-[600px] max-w-[94vw]"
      >
        <AssembliesSection incidentId={incidentId} />
      </Modal>
    </div>
  );
}

/**
 * Surfaces byte-identical re-uploads (same SHA-256). The phash matcher
 * already filters these out of the moments list — this card is the place
 * to find and prune them. Hidden when no duplicates exist so it doesn't
 * clutter the rail in the common case.
 */
function DuplicatesCard({ incidentId }: { incidentId: string }) {
  const { data } = useIncidentDuplicates(incidentId);
  const groups = data?.groups ?? [];
  if (groups.length === 0) return null;

  const totalExtras = groups.reduce((acc, g) => acc + g.videos.length - 1, 0);

  return (
    <section className="rounded-md border border-marker-amber/40 bg-card/40 p-3 flex flex-col gap-2">
      <div className="flex items-baseline gap-2">
        <Copy size={12} className="text-marker-amber self-center" />
        <span className="text-prose-xs uppercase tracking-wider text-ink-secondary">
          Duplicates
        </span>
        <span className="ml-auto text-prose-xs text-ink-tertiary font-tabular">
          {groups.length} {groups.length === 1 ? "set" : "sets"}
        </span>
      </div>
      <p className="text-prose-xs text-ink-tertiary">
        Same source file uploaded more than once.{" "}
        {totalExtras === 1 ? "1 extra copy" : `${totalExtras} extra copies`}{" "}
        — open one to delete it.
      </p>
      <ul className="flex flex-col gap-1.5">
        {groups.map((g) => (
          <DuplicateRow key={g.original_hash} group={g} />
        ))}
      </ul>
    </section>
  );
}

function DuplicateRow({ group }: { group: DuplicateGroup }) {
  const filename =
    group.videos[0]?.original_filename ?? group.original_hash.slice(0, 8);
  return (
    <li className="rounded border border-border/60 bg-page/60 p-2">
      <div className="flex items-center gap-2 text-prose-xs">
        <span className="text-ink-secondary truncate flex-1">{filename}</span>
        <span className="text-ink-tertiary font-tabular shrink-0">
          {group.videos.length} copies
        </span>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {group.videos.map((v) => (
          <button
            key={v.id}
            type="button"
            onClick={() =>
              useCaseBoardSelection.getState().selectVideo(v.id)
            }
            className={cn(
              "text-[10px] font-tabular px-1.5 py-0.5 rounded",
              "bg-card hover:bg-accent/10 text-ink-tertiary hover:text-ink-primary",
              "ring-1 ring-border transition-colors",
            )}
            title={`Open video ${v.id}`}
          >
            {v.id.slice(0, 8)}
          </button>
        ))}
      </div>
    </li>
  );
}

function RailCard({
  Icon,
  title,
  count,
  children,
  onManage,
  manageLabel,
  ManageIcon,
}: {
  Icon: LucideIcon;
  title: string;
  count: number;
  children: React.ReactNode;
  onManage: () => void;
  manageLabel: string;
  ManageIcon: LucideIcon;
}) {
  return (
    <section
      className={cn(
        "rounded-md border border-border bg-card/40 p-3",
        "flex flex-col gap-2",
      )}
    >
      <div className="flex items-baseline gap-2">
        <Icon size={12} className="text-ink-tertiary self-center" />
        <span className="text-prose-xs uppercase tracking-wider text-ink-secondary">
          {title}
        </span>
        <span className="ml-auto text-prose-xs text-ink-tertiary font-tabular">
          {count}
        </span>
      </div>
      <div className="min-h-[1.25rem]">{children}</div>
      <div className="-mb-1 -mr-1 flex justify-end">
        <Button size="sm" variant="ghost" onClick={onManage}>
          <ManageIcon size={11} />
          {manageLabel}
        </Button>
      </div>
    </section>
  );
}
