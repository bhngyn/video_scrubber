/**
 * Types — visual-category matching for an incident.
 *
 * Reframed from the old "People & Things" identity workflow. The shift:
 * the centerpiece question moved from "is this the same person?" to
 * "is this the same *type* of person?" (e.g. all police officers in
 * frame, regardless of which specific officer). Same backend, lower
 * default similarity threshold, microcopy that matches the new framing.
 *
 * Three columns: Types (curated) | Visually similar groups (auto-clusters
 * from the embedding library) | Inspector (selected type).
 *
 * Honest copy: visually-similar groups are *suggestions* — at the lower
 * default threshold (0.50) the model will mix in occasional false
 * positives. Drag the "Looseness" slider tighter to be more
 * conservative; the slider re-runs the cluster query without a reload.
 */
import { useState } from "react";
import {
  AlertTriangle,
  Lock,
  Plus,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import { Button } from "@/components/Button";
import { SpriteThumbnail } from "@/components/SpriteThumbnail";
import { Tip } from "@/components/Tooltip";
import {
  useAssignIdentityMembers,
  useAutoClusters,
  useCreateIdentity,
  useDeleteIdentity,
  useDetectionSummary,
  useIdentities,
  useIdentity,
  useUpdateIdentity,
} from "@/lib/queries";
import type { AutoCluster, ClusterMember, IdentityRead } from "@/lib/types";
import { cn } from "@/lib/cn";


interface Props {
  incidentId: string;
}

const TYPE_PALETTE = [
  "#5b8def",
  "#e5484d",
  "#46a758",
  "#f76808",
  "#a55efc",
  "#0080d8",
  "#ec488d",
  "#80b8c8",
];

// Default looseness — 0.50 cosine on DINOv2 person crops clusters by
// uniform / silhouette / colour rather than per-officer identity. Tighten
// toward 0.85+ to start splitting one cluster into individual people.
const DEFAULT_LOOSENESS = 0.5;


export function TypesTab({ incidentId }: Props) {
  const [threshold, setThreshold] = useState(DEFAULT_LOOSENESS);
  // ``classes=null`` means "any class" — type matching wants police +
  // security + medical to surface together, even if YOLO labelled some of
  // them as different sub-classes downstream.
  const [classes, setClasses] = useState<string | null>(null);
  const [selectedTypeId, setSelectedTypeId] = useState<string | null>(null);

  const { data: types = [] } = useIdentities(incidentId);
  const { data: detectionSummary } = useDetectionSummary(incidentId);
  const { data: clusters, isLoading: clustersLoading } = useAutoClusters(
    incidentId,
    threshold,
    { classes, hideAssigned: true },
  );

  const total = detectionSummary?.total_detections ?? 0;
  if (total === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-prose-sm text-ink-tertiary p-8 text-center">
        <Users size={36} className="mb-3 opacity-40" />
        <p className="font-medium text-ink-secondary">
          No detection data yet for this incident.
        </p>
        <p className="mt-1 max-w-md">
          The vision ingest job runs after the proxy completes for each video.
          Watch the queue badge in the header — once vision data is available,
          types and visually similar groups will populate here automatically.
        </p>
      </div>
    );
  }

  return (
    <div className="flex-1 flex min-h-0">
      <TypesColumn
        incidentId={incidentId}
        types={types}
        selectedTypeId={selectedTypeId}
        onSelect={setSelectedTypeId}
      />
      <SuggestionsColumn
        incidentId={incidentId}
        threshold={threshold}
        onThresholdChange={setThreshold}
        classes={classes}
        onClassesChange={setClasses}
        clusters={clusters?.clusters ?? []}
        encoder={clusters?.encoder ?? ""}
        clustersLoading={clustersLoading}
        selectedTypeId={selectedTypeId}
      />
      <InspectorColumn
        incidentId={incidentId}
        typeId={selectedTypeId}
        onClose={() => setSelectedTypeId(null)}
      />
    </div>
  );
}


// ---------------------------------------------------------------------------
// Left column — types
// ---------------------------------------------------------------------------


function TypesColumn({
  incidentId,
  types,
  selectedTypeId,
  onSelect,
}: {
  incidentId: string;
  types: IdentityRead[];
  selectedTypeId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const create = useCreateIdentity(incidentId);
  return (
    <div className="w-64 shrink-0 border-r border-border flex flex-col bg-bg-base">
      <header className="px-3 py-2 border-b border-border">
        <h2 className="text-prose-xs uppercase tracking-wider text-ink-tertiary">
          Types
        </h2>
        <p className="text-prose-xs text-ink-tertiary mt-0.5">
          {types.length} curated · {types.reduce(
            (sum, i) => sum + i.member_count,
            0,
          )}{" "}
          members
        </p>
      </header>
      <div className="overflow-y-auto flex-1">
        {types.length === 0 ? (
          <p className="p-3 text-prose-xs text-ink-tertiary">
            No types yet. Create one (e.g. "Police", "Medical", "Civilian")
            and add visually similar groups into it.
          </p>
        ) : (
          <ul>
            {types.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => onSelect(t.id)}
                  className={cn(
                    "w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-card",
                    t.id === selectedTypeId && "bg-card",
                  )}
                >
                  <span
                    className="w-3 h-3 rounded-full shrink-0"
                    style={{ backgroundColor: t.color }}
                    aria-hidden
                  />
                  <span className="flex-1 truncate text-prose-sm">
                    {t.label}
                  </span>
                  {t.locked && (
                    <Tip label="Locked — changes disabled">
                      <Lock size={11} className="text-ink-tertiary" />
                    </Tip>
                  )}
                  <span className="text-prose-xs text-ink-tertiary font-tabular">
                    {t.member_count}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <footer className="border-t border-border p-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            const label = window.prompt(
              "Name this type (e.g. 'Police', 'Security', 'Medical'):",
            );
            if (!label) return;
            create.mutate(
              {
                label,
                color: TYPE_PALETTE[
                  Math.floor(Math.random() * TYPE_PALETTE.length)
                ],
              },
              {
                onSuccess: (created) => onSelect(created.id),
              },
            );
          }}
          disabled={create.isPending}
        >
          <Plus size={12} />
          New type
        </Button>
      </footer>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Middle column — visually similar groups (auto-clusters)
// ---------------------------------------------------------------------------


function SuggestionsColumn({
  incidentId,
  threshold,
  onThresholdChange,
  classes,
  onClassesChange,
  clusters,
  encoder,
  clustersLoading,
  selectedTypeId,
}: {
  incidentId: string;
  threshold: number;
  onThresholdChange: (n: number) => void;
  classes: string | null;
  onClassesChange: (s: string | null) => void;
  clusters: AutoCluster[];
  encoder: string;
  clustersLoading: boolean;
  selectedTypeId: string | null;
}) {
  return (
    <div className="flex-1 min-w-0 border-r border-border flex flex-col bg-bg-base">
      <header className="px-3 py-2 border-b border-border space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-prose-xs uppercase tracking-wider text-ink-tertiary">
            Visually similar groups
          </h2>
          <span className="text-prose-xs text-ink-tertiary font-tabular truncate">
            {encoder ? `encoder ${encoder}` : ""}
          </span>
        </div>
        <p className="text-prose-xs text-ink-tertiary">
          Lower the slider for permissive matching (different uniforms still
          group together). Raise it to split one type into individual people.
        </p>
        <div className="flex items-center gap-3">
          <label className="text-prose-xs text-ink-secondary">Tight</label>
          <input
            type="range"
            min={0.3}
            max={0.95}
            step={0.01}
            value={threshold}
            onChange={(e) => onThresholdChange(Number(e.target.value))}
            className="flex-1"
            aria-label="Looseness — lower groups types, higher splits identities"
          />
          <span className="text-prose-xs font-tabular text-ink-secondary w-10 text-right">
            {threshold.toFixed(2)}
          </span>
          <label className="text-prose-xs text-ink-secondary">Loose</label>
        </div>
        <div className="flex items-center gap-1.5 text-prose-xs">
          <span className="text-ink-tertiary">Class:</span>
          {(["person", "car", "truck", "bicycle", null] as const).map((c) => (
            <button
              key={c ?? "any"}
              type="button"
              className={cn(
                "px-1.5 py-0.5 rounded border",
                c === classes
                  ? "bg-accent text-bg-base border-accent"
                  : "bg-card text-ink-secondary border-border hover:text-ink-primary",
              )}
              onClick={() => onClassesChange(c)}
            >
              {c ?? "any"}
            </button>
          ))}
        </div>
      </header>
      <div className="overflow-y-auto flex-1">
        {clustersLoading ? (
          <p className="p-3 text-prose-xs text-ink-tertiary">Clustering…</p>
        ) : clusters.length === 0 ? (
          <p className="p-3 text-prose-xs text-ink-tertiary">
            No groups at this threshold. Try moving the slider toward
            <span className="text-ink-secondary"> Loose</span>.
          </p>
        ) : (
          <ul className="grid grid-cols-1 lg:grid-cols-2 gap-2 p-2">
            {clusters.map((c) => (
              <ClusterCard
                key={c.representative_detection_id}
                cluster={c}
                incidentId={incidentId}
                selectedTypeId={selectedTypeId}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}


function ClusterCard({
  cluster,
  incidentId,
  selectedTypeId,
}: {
  cluster: AutoCluster;
  incidentId: string;
  selectedTypeId: string | null;
}) {
  const assign = useAssignIdentityMembers(incidentId);
  const previewMembers = cluster.members.slice(0, 9);

  return (
    <li className="border border-border rounded-md bg-panel p-2">
      <div className="flex items-baseline justify-between mb-1.5">
        <span className="text-prose-xs">
          <span className="font-medium">{cluster.class_name}</span>{" "}
          <span className="text-ink-tertiary">· {cluster.members.length}</span>
        </span>
        {cluster.hard_case && (
          <Tip
            label="Top similarity scores cluster tightly — the model may not be able to tell these apart. Review carefully."
          >
            <span className="text-amber-500 inline-flex items-center gap-0.5 text-prose-xs">
              <AlertTriangle size={10} />
              hard
            </span>
          </Tip>
        )}
      </div>
      <div className="grid grid-cols-3 gap-1 mb-2">
        {previewMembers.map((m) => (
          <ClusterMemberThumb key={m.detection_id} member={m} />
        ))}
      </div>
      <div className="flex justify-end">
        <Button
          variant="primary"
          size="sm"
          disabled={!selectedTypeId || assign.isPending}
          onClick={() => {
            if (!selectedTypeId) return;
            assign.mutate({
              identityId: selectedTypeId,
              detectionIds: cluster.members.map((m) => m.detection_id),
              source: "auto",
            });
          }}
        >
          <UserPlus size={11} />
          {selectedTypeId ? "Add to type" : "Pick type →"}
        </Button>
      </div>
    </li>
  );
}


function ClusterMemberThumb({ member }: { member: ClusterMember }) {
  return (
    <Tip
      label={`frame ${member.frame_number} · ${(
        member.similarity_to_centroid * 100
      ).toFixed(0)}% to centroid`}
    >
      <div className="aspect-square overflow-hidden rounded ring-1 ring-border bg-bg-base">
        <SpriteThumbnail
          incidentId="unused"  /* fps + sprite path is per-video — see hook */
          videoId={member.video_id}
          fps={30}
          frame={member.frame_number}
          width={120}
          className=""
        />
      </div>
    </Tip>
  );
}


// ---------------------------------------------------------------------------
// Right column — selected type inspector
// ---------------------------------------------------------------------------


function InspectorColumn({
  incidentId,
  typeId,
  onClose,
}: {
  incidentId: string;
  typeId: string | null;
  onClose: () => void;
}) {
  const { data, isLoading } = useIdentity(typeId);
  const update = useUpdateIdentity(incidentId);
  const del = useDeleteIdentity(incidentId);

  if (!typeId) {
    return (
      <div className="w-80 shrink-0 bg-bg-base p-4 text-prose-sm text-ink-tertiary">
        Select a type on the left, or create a new one to start.
      </div>
    );
  }
  if (isLoading || !data) {
    return (
      <div className="w-80 shrink-0 bg-bg-base p-4 text-prose-sm text-ink-tertiary">
        Loading…
      </div>
    );
  }
  const { identity: type, members, exclusions } = data;
  return (
    <div className="w-80 shrink-0 bg-bg-base flex flex-col">
      <header className="border-b border-border px-3 py-2 flex items-start gap-2">
        <span
          className="w-3 h-3 rounded-full mt-1 shrink-0"
          style={{ backgroundColor: type.color }}
        />
        <div className="flex-1 min-w-0">
          <div className="font-medium truncate">{type.label}</div>
          <div className="text-prose-xs text-ink-tertiary font-tabular">
            {type.member_count} member
            {type.member_count === 1 ? "" : "s"} ·{" "}
            {exclusions.length} excluded
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close inspector"
          className="text-ink-tertiary hover:text-ink-primary p-1 -m-1"
        >
          <X size={14} />
        </button>
      </header>
      <div className="overflow-y-auto flex-1">
        <section className="p-3 border-b border-border">
          <div className="flex items-center justify-between text-prose-xs mb-2">
            <span className="uppercase tracking-wider text-ink-tertiary">
              Members
            </span>
            <span className="text-ink-tertiary font-tabular">
              {members.length}
            </span>
          </div>
          {members.length === 0 ? (
            <p className="text-prose-xs text-ink-tertiary">
              No members yet. Add a visually similar group from the middle
              column, or click a detection box on the player to assign it
              here.
            </p>
          ) : (
            <ul className="space-y-1">
              {members.slice(0, 24).map((m) => (
                <li
                  key={m.id}
                  className="flex items-center gap-2 text-prose-xs"
                >
                  <span className="font-tabular text-ink-secondary">
                    det {m.detection_id}
                  </span>
                  <span className="text-ink-tertiary truncate flex-1">
                    {m.source} · {(m.confidence * 100).toFixed(0)}%
                  </span>
                </li>
              ))}
              {members.length > 24 && (
                <li className="text-prose-xs text-ink-tertiary">
                  +{members.length - 24} more
                </li>
              )}
            </ul>
          )}
        </section>
        <section className="p-3 border-b border-border">
          <div className="text-prose-xs uppercase tracking-wider text-ink-tertiary mb-2">
            Status
          </div>
          <label className="flex items-center gap-2 text-prose-xs cursor-pointer">
            <input
              type="checkbox"
              checked={type.locked}
              onChange={(e) =>
                update.mutate({ id: type.id, locked: e.target.checked })
              }
            />
            <span>
              <span className="font-medium">Lock type</span>
              <span className="text-ink-tertiary">
                {" "}
                — freeze membership; auto-clustering can't modify it.
              </span>
            </span>
          </label>
        </section>
      </div>
      <footer className="border-t border-border p-2">
        <Button
          variant="danger"
          size="sm"
          onClick={() => {
            if (
              window.confirm(
                `Delete type "${type.label}" and unassign its ${members.length} members?`,
              )
            ) {
              del.mutate(type.id, { onSuccess: onClose });
            }
          }}
          disabled={del.isPending}
        >
          <Trash2 size={11} />
          Delete type
        </Button>
      </footer>
    </div>
  );
}
