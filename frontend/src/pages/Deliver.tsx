/**
 * Deliver — replaces the single "Export Premiere XML" button.
 *
 * The investigator's anxiety pre-export isn't "what will the XML look like?"
 * — it's "did I forget anything, and will Premiere actually open this?"
 * This view answers both with a structured tree of every sequence that will
 * be in the XML plus a pre-flight validator that flags the things that
 * make Premiere choke or that point to incomplete work.
 *
 * Three sections, each driven by data the Case Board already has:
 *
 *   - Sequences: what will be exported (standalone videos, sync groups,
 *     assemblies). Each row shows the sequence name, kind, frame rate, and
 *     a count of clips/markers/tracks so the investigator can verify scope
 *     at a glance.
 *
 *   - Pre-flight: actionable warnings — missing markers on a standalone
 *     clip, sync groups with default offsets, assemblies with no segments,
 *     videos still ingesting. Each row links to the place where the
 *     investigator can fix it.
 *
 *   - Footer: download button. The export endpoint hasn't changed, so the
 *     button is just a styled `<a>` with `download` set; we don't need a
 *     POST to opt sequences in/out yet. Everything in the tree above will
 *     be in the file.
 */
import { useMemo, useState } from "react";
import { useNavigate, useOutletContext } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Film,
  Layers,
  Loader2,
  MapPin,
  Sparkles,
  Users,
  Video as VideoIcon,
  type LucideIcon,
} from "lucide-react";

import { Button } from "@/components/Button";
import { draftCutFromMarkers } from "@/lib/assembly";
import {
  useAssemblies,
  useIncidentAllMarkers,
  useIncidentVideos,
  useJobsByVideo,
  useSyncGroups,
} from "@/lib/queries";
import type { WorkspaceContext } from "@/components/workspace/WorkspaceLayout";
import { formatTimecode } from "@/util/frames";
import type {
  AssemblyRead,
  JobRead,
  MarkerRead,
  SyncGroupRead,
  VideoRead,
} from "@/lib/types";
import { cn } from "@/lib/cn";

// ---------------------------------------------------------------------------
// Pure helpers — derived purely from incident data, no new endpoints.
// ---------------------------------------------------------------------------

interface Sequence {
  kind: "standalone" | "sync-group" | "assembly";
  id: string;
  name: string;
  detail: string;
  Icon: LucideIcon;
}

function buildSequences(
  videos: VideoRead[],
  syncGroups: SyncGroupRead[],
  assemblies: AssemblyRead[],
  markers: MarkerRead[],
): Sequence[] {
  const videoById = new Map(videos.map((v) => [v.id, v]));
  const groupedVideoIds = new Set<string>();
  for (const g of syncGroups) for (const m of g.members) groupedVideoIds.add(m.video_id);
  const markerCountByVideo = new Map<string, number>();
  for (const m of markers) {
    markerCountByVideo.set(
      m.video_id,
      (markerCountByVideo.get(m.video_id) ?? 0) + 1,
    );
  }

  const out: Sequence[] = [];
  for (const v of videos) {
    if (groupedVideoIds.has(v.id)) continue;
    const mc = markerCountByVideo.get(v.id) ?? 0;
    out.push({
      kind: "standalone",
      id: `standalone:${v.id}`,
      name: v.original_filename,
      detail: `${formatTimecode(v.duration_seconds ?? 0)} · ${mc} marker${mc === 1 ? "" : "s"}`,
      Icon: VideoIcon,
    });
  }
  for (const g of syncGroups) {
    const memberFiles = g.members
      .map((m) => videoById.get(m.video_id)?.original_filename ?? "?")
      .join(" · ");
    out.push({
      kind: "sync-group",
      id: `sync-group:${g.id}`,
      name: g.name.trim() || `Sync group · ${g.members.length} cameras`,
      detail: memberFiles,
      Icon: Users,
    });
  }
  for (const a of assemblies) {
    const tracks = new Set(a.segments.map((s) => s.track_index)).size;
    out.push({
      kind: "assembly",
      id: `assembly:${a.id}`,
      name: a.name.trim() || "Untitled assembly",
      detail: `${a.segments.length} clips · ${tracks} track${tracks === 1 ? "" : "s"} · ${a.frame_rate}${a.ntsc ? " ntsc" : ""} fps`,
      Icon: Layers,
    });
  }
  return out;
}

interface Warning {
  level: "warn" | "info";
  title: string;
  body: string;
  /** Optional href to navigate where the investigator can resolve it. */
  href?: string;
}

function buildPreflight(
  videos: VideoRead[],
  syncGroups: SyncGroupRead[],
  assemblies: AssemblyRead[],
  markers: MarkerRead[],
  jobsByVideo: Map<string, JobRead[]>,
  incidentId: string,
): Warning[] {
  const out: Warning[] = [];
  const videoById = new Map(videos.map((v) => [v.id, v]));

  // Videos still ingesting → exported sequences will reference originals
  // that exist on disk but the proxy / probe metadata may not match yet.
  for (const v of videos) {
    const jobs = jobsByVideo.get(v.id) ?? [];
    const failed = jobs.filter((j) => j.status === "failed");
    const busy = jobs.filter((j) => j.status === "pending" || j.status === "processing");
    if (failed.length > 0) {
      out.push({
        level: "warn",
        title: `${v.original_filename}: ${failed.length} failed job${failed.length === 1 ? "" : "s"}`,
        body: "Premiere can still open this clip, but downstream features (waveform, motion, scene matches) won't render in the editor's metadata pane.",
        href: `/incidents/${incidentId}/videos/${v.id}`,
      });
    } else if (busy.length > 0) {
      out.push({
        level: "info",
        title: `${v.original_filename}: ${busy.length} job${busy.length === 1 ? "" : "s"} still processing`,
        body: "Sequence will export. Waveform / thumbnail data may be incomplete until the worker finishes.",
        href: `/incidents/${incidentId}/videos/${v.id}`,
      });
    }
  }

  // Phash is the input to scene matches → moments → auto-suggested sync
  // groups. Exporting before phash completes silently omits any sync groups
  // the investigator might have created from those suggestions. Surface
  // outstanding phash work explicitly so the investigator knows the export
  // is "early" in that sense.
  let phashFailed = 0;
  let phashBusy = 0;
  let phashTotal = 0;
  for (const v of videos) {
    const jobs = jobsByVideo.get(v.id) ?? [];
    const phash = jobs.find((j) => j.kind === "phash");
    if (!phash) continue;
    phashTotal += 1;
    if (phash.status === "failed") phashFailed += 1;
    else if (phash.status === "pending" || phash.status === "processing") phashBusy += 1;
  }
  if (phashFailed > 0) {
    out.push({
      level: "warn",
      title: `Scene-hash failed on ${phashFailed} of ${phashTotal} video${phashTotal === 1 ? "" : "s"}`,
      body: "Premiere export will succeed but cross-camera scene matching is incomplete. Open the affected videos to inspect the failure or requeue the job.",
    });
  }
  if (phashBusy > 0) {
    out.push({
      level: "info",
      title: `Scene-hash still computing on ${phashBusy} of ${phashTotal} video${phashTotal === 1 ? "" : "s"}`,
      body: "Auto-suggested sync groups based on shared moments may not appear until phash finishes on every video. Consider waiting before delivering.",
    });
  }

  // Assemblies with zero segments — won't export a useful sequence.
  for (const a of assemblies) {
    if (a.segments.length === 0) {
      out.push({
        level: "warn",
        title: `Assembly "${a.name || "Untitled"}" has no clips`,
        body: "Premiere will get an empty sequence. Add segments or remove the assembly.",
        href: `/incidents/${incidentId}/assemblies/${a.id}`,
      });
    }
  }

  // Assemblies referencing markers/segments out of source video bounds.
  for (const a of assemblies) {
    for (const s of a.segments) {
      const v = videoById.get(s.video_id);
      if (!v?.frame_count) continue;
      if (s.source_in_frame < 0 || s.source_out_frame > v.frame_count) {
        out.push({
          level: "warn",
          title: `Assembly "${a.name || "Untitled"}" clip is out of bounds`,
          body: `Source range ${s.source_in_frame}–${s.source_out_frame} exceeds ${v.original_filename}'s ${v.frame_count}-frame length. Trim or remove the clip.`,
          href: `/incidents/${incidentId}/assemblies/${a.id}`,
        });
      }
    }
  }

  // Sync groups where every member has offset 0 — usually means they were
  // created but never aligned.
  for (const g of syncGroups) {
    if (g.members.length >= 2 && g.members.every((m) => m.offset_frames === 0)) {
      out.push({
        level: "info",
        title: `Sync group "${g.name || "Untitled"}" has no offsets`,
        body: "All members are aligned at frame 0. Premiere will stack the clips identically — set offsets in Sync Review to time-align them, or accept the sync group as a multi-cam alternate-angle bundle.",
        href: `/incidents/${incidentId}/sync-groups/${g.id}`,
      });
    }
  }

  // Markers attached to videos that are part of a sync group → exported on
  // the group's sequence, not the standalone video. Just informational.
  const groupedVideoIds = new Set<string>();
  for (const g of syncGroups) for (const m of g.members) groupedVideoIds.add(m.video_id);
  const markersInGrouped = markers.filter((m) => groupedVideoIds.has(m.video_id)).length;
  if (markersInGrouped > 0) {
    out.push({
      level: "info",
      title: `${markersInGrouped} marker${markersInGrouped === 1 ? "" : "s"} on sync-grouped videos`,
      body: "These markers will appear on the sync group's sequence rather than on a standalone clip — Premiere shows them under the multi-camera sequence.",
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function DeliverMode() {
  const { incident } = useOutletContext<WorkspaceContext>();
  const id = incident.id;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: videos = [] } = useIncidentVideos(id);
  const { data: syncGroups = [] } = useSyncGroups(id);
  const { data: assemblies = [] } = useAssemblies(id);
  const { data: markers = [] } = useIncidentAllMarkers(id);
  const videoIds = useMemo(() => videos.map((v) => v.id), [videos]);
  const jobsByVideo = useJobsByVideo(videoIds);

  const sequences = useMemo(
    () => buildSequences(videos, syncGroups, assemblies, markers),
    [videos, syncGroups, assemblies, markers],
  );
  const warnings = useMemo(
    () => buildPreflight(videos, syncGroups, assemblies, markers, jobsByVideo, id),
    [videos, syncGroups, assemblies, markers, jobsByVideo, id],
  );
  const blockingWarnings = warnings.filter((w) => w.level === "warn");

  // Banner state — "you've got marks but no cut, want one?"
  const segmentMarkers = useMemo(
    () => markers.filter((m) => m.kind === "segment" && m.end_frame != null),
    [markers],
  );
  const showDraftBanner =
    assemblies.length === 0 && segmentMarkers.length > 0;
  const [draftDismissed, setDraftDismissed] = useState(false);
  const [draftBusy, setDraftBusy] = useState(false);
  async function onDraftCut() {
    setDraftBusy(true);
    try {
      const newId = await draftCutFromMarkers(qc, id, segmentMarkers);
      navigate(`/incidents/${id}/assemblies/${newId}`);
    } finally {
      setDraftBusy(false);
    }
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-4xl w-full mx-auto px-6 py-8">
        <header className="mb-6">
          <h1 className="text-prose-xl font-medium">Deliver</h1>
          <p className="text-prose-sm text-ink-tertiary mt-1">
            Premiere XML preview and pre-flight checks for <span className="text-ink-secondary">{incident.name || "this incident"}</span>.
            The XML references original files via <span className="font-mono">HOST_DATA_ROOT</span> so Premiere can find them on the host filesystem.
          </p>
        </header>

        {showDraftBanner && !draftDismissed && (
          <section
            className={cn(
              "mb-6 rounded-md border border-accent/40 bg-accent/[0.06] p-4",
              "flex items-start gap-3",
            )}
          >
            <Sparkles size={16} className="text-accent shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="text-prose-sm text-ink-primary font-medium">
                Want to deliver a pre-arranged cut instead?
              </div>
              <div className="text-prose-xs text-ink-tertiary mt-1 leading-relaxed">
                You're about to export {videos.length} source video{videos.length === 1 ? "" : "s"} with{" "}
                {markers.length} marker annotation{markers.length === 1 ? "" : "s"} — Premiere-ready as-is.
                Or draft a flat cut from your{" "}
                <span className="font-tabular">{segmentMarkers.length}</span>{" "}
                segment marker{segmentMarkers.length === 1 ? "" : "s"} so the export contains an arranged sequence too.
              </div>
              <div className="flex items-center gap-2 mt-3">
                <Button
                  variant="primary"
                  onClick={onDraftCut}
                  disabled={draftBusy}
                  aria-label="Draft a cut from segment markers"
                >
                  {draftBusy ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Sparkles size={12} />
                  )}
                  Draft cut from markers
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => setDraftDismissed(true)}
                  aria-label="Continue to download as-is"
                >
                  Continue to download
                </Button>
              </div>
            </div>
          </section>
        )}

        <section className="mb-8">
          <SectionHeader Icon={Film} title="Sequences" count={sequences.length} />
          {sequences.length === 0 ? (
            <EmptyState>
              No videos, sync groups, or assemblies in this incident yet.
            </EmptyState>
          ) : (
            <ul className="rounded-md border border-border divide-y divide-border bg-card/40">
              {sequences.map((s) => (
                <li
                  key={s.id}
                  className="px-4 py-3 flex items-start gap-3"
                >
                  <s.Icon size={14} className="text-ink-tertiary mt-0.5 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-prose-sm text-ink-primary truncate">
                      {s.name}
                    </div>
                    <div className="text-prose-xs text-ink-tertiary truncate">
                      {s.detail}
                    </div>
                  </div>
                  <span className="text-[10px] uppercase tracking-wider text-ink-tertiary shrink-0">
                    {s.kind === "standalone"
                      ? "Standalone"
                      : s.kind === "sync-group"
                      ? "Sync group"
                      : "Assembly"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mb-8">
          <SectionHeader
            Icon={blockingWarnings.length > 0 ? AlertTriangle : CheckCircle2}
            iconClass={
              blockingWarnings.length > 0
                ? "text-status-failed"
                : "text-status-ready"
            }
            title="Pre-flight"
            count={warnings.length}
          />
          {warnings.length === 0 ? (
            <EmptyState>
              No issues. The XML should open cleanly in Premiere.
            </EmptyState>
          ) : (
            <ul className="rounded-md border border-border divide-y divide-border bg-card/40">
              {warnings.map((w, i) => (
                <li
                  key={i}
                  className={cn(
                    "px-4 py-3 flex items-start gap-3",
                    w.href && "cursor-pointer hover:bg-card/60 transition-colors",
                  )}
                  onClick={() => w.href && navigate(w.href)}
                >
                  <span
                    className={cn(
                      "mt-0.5 shrink-0",
                      w.level === "warn"
                        ? "text-status-failed"
                        : "text-ink-tertiary",
                    )}
                  >
                    {w.level === "warn" ? (
                      <AlertTriangle size={14} />
                    ) : (
                      <MapPin size={14} />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-prose-sm text-ink-primary">
                      {w.title}
                    </div>
                    <div className="text-prose-xs text-ink-tertiary mt-0.5">
                      {w.body}
                    </div>
                  </div>
                  {w.href && (
                    <span className="text-[10px] uppercase tracking-wider text-accent shrink-0 mt-1">
                      Resolve →
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <footer className="flex items-center justify-between pt-6 border-t border-border">
          <p className="text-prose-xs text-ink-tertiary max-w-md">
            The XML packages every sequence above. Per-row exclusion isn't
            wired yet — open the relevant page to delete what you don't want.
          </p>
          <a
            href={`/api/incidents/${id}/export.xml`}
            download
            className={cn(
              "inline-flex items-center gap-2 h-10 px-4 rounded-md text-prose-sm font-medium",
              "bg-accent text-page hover:bg-accent/90 transition-colors",
            )}
          >
            <Download size={14} /> Download Premiere XML
          </a>
        </footer>
      </div>
    </div>
  );
}

function SectionHeader({
  Icon,
  title,
  count,
  iconClass,
}: {
  Icon: LucideIcon;
  title: string;
  count: number;
  iconClass?: string;
}) {
  return (
    <h2 className="flex items-center gap-2 text-prose-xs uppercase tracking-wider text-ink-secondary mb-2">
      <Icon size={12} className={iconClass ?? "text-ink-tertiary"} />
      {title}
      <span className="font-tabular text-ink-tertiary">{count}</span>
    </h2>
  );
}

function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-dashed border-border bg-page/40 px-4 py-6 text-center text-prose-sm text-ink-tertiary">
      {children}
    </div>
  );
}
