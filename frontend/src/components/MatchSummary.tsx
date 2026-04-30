/**
 * Per-video cross-video scene-match suggestions.
 *
 * Renders a thin canvas strip mirroring ``MarkerSummary``'s visual idiom so
 * investigators don't have to learn a new component, with a faint hatched
 * background to telegraph "these are *suggestions*, not authored markers."
 *
 * Strip semantics:
 *   - Each translucent band is one match group between this video and one
 *     partner clip; the band's x-range is the matched seconds in *this*
 *     video. Band color is per-partner (deterministic from partner id) so
 *     the same partner reads identically across every video's strip.
 *   - Click a band → expand the comparison drawer below the row, listing
 *     each match with side-by-side thumbnails and "Open at <ts>" links.
 *
 * Hidden when:
 *   - The incident has only this one video (no peers to match against), or
 *   - The vision job for this video is still pending, or
 *   - There are zero matches.
 *
 * Matches come from DINOv2 cosine similarity over frame embeddings.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useQueries } from "@tanstack/react-query";
import { ChevronRight, Sparkles } from "lucide-react";

import { Thumbnail } from "@/components/Thumbnail";
import {
  useIncidentSceneMatches,
  useIncidentVideos,
  useVideoJobs,
} from "@/lib/queries";
import { videoIdToColor } from "@/lib/matchPalette";
import { cn } from "@/lib/cn";
import type {
  JobRead,
  SceneMatchGroup,
  SceneMatchPair,
  VideoRead,
} from "@/lib/types";

interface MatchSummaryProps {
  incidentId: string;
  videoId: string;
  durationSeconds: number | null;
}

const STRIP_HEIGHT = 16;

/** A pair-from-this-video's-perspective: this-side / other-side coords resolved. */
interface ProjectedBand {
  groupId: string;
  partnerId: string;
  partnerLabel: string;
  partnerColor: string;
  thisStartFrame: number;
  thisStartSeconds: number;
  thisEndFrame: number;
  thisEndSeconds: number;
  otherStartFrame: number;
  otherStartSeconds: number;
  otherEndFrame: number;
  otherEndSeconds: number;
  similarity: number;
}

function projectBandsForVideo(
  videoId: string,
  groups: readonly SceneMatchGroup[],
  videos: readonly VideoRead[],
): ProjectedBand[] {
  const labelOf = (id: string) =>
    videos.find((v) => v.id === id)?.original_filename ?? id.slice(0, 8);
  const out: ProjectedBand[] = [];
  for (const grp of groups) {
    if (grp.video_a_id !== videoId && grp.video_b_id !== videoId) continue;
    const isA = grp.video_a_id === videoId;
    const partnerId = isA ? grp.video_b_id : grp.video_a_id;
    for (let i = 0; i < grp.pairs.length; i++) {
      const p = grp.pairs[i];
      out.push(projectPair(p, isA, partnerId, labelOf(partnerId), grp, i));
    }
  }
  out.sort((x, y) => x.thisStartSeconds - y.thisStartSeconds);
  return out;
}

function projectPair(
  p: SceneMatchPair,
  isA: boolean,
  partnerId: string,
  partnerLabel: string,
  grp: SceneMatchGroup,
  i: number,
): ProjectedBand {
  return {
    groupId: `${grp.video_a_id}|${grp.video_b_id}|${i}`,
    partnerId,
    partnerLabel,
    partnerColor: videoIdToColor(partnerId),
    thisStartFrame: isA ? p.a_start_frame : p.b_start_frame,
    thisStartSeconds: isA ? p.a_start_seconds : p.b_start_seconds,
    thisEndFrame: isA ? p.a_end_frame : p.b_end_frame,
    thisEndSeconds: isA ? p.a_end_seconds : p.b_end_seconds,
    otherStartFrame: isA ? p.b_start_frame : p.a_start_frame,
    otherStartSeconds: isA ? p.b_start_seconds : p.a_start_seconds,
    otherEndFrame: isA ? p.b_end_frame : p.a_end_frame,
    otherEndSeconds: isA ? p.b_end_seconds : p.a_end_seconds,
    similarity: p.similarity,
  };
}

export function MatchSummary({
  incidentId,
  videoId,
  durationSeconds,
}: MatchSummaryProps) {
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const { data: matches } = useIncidentSceneMatches(incidentId);
  const { data: ownJobs = [] } = useVideoJobs(videoId, { pollMs: 5000 });

  const peerVideoIds = useMemo(
    () => videos.filter((v) => v.id !== videoId).map((v) => v.id),
    [videos, videoId],
  );

  // Observe the peer-jobs cache without spawning fetches: ``useIncidentJobsLive``
  // (mounted at IngestPanel) already populates these keys via SSE; ``enabled:
  // false`` makes useQueries a pure cache reader. Without this, the strip
  // would render the matches it has so far while peers were still hashing —
  // showing fewer bands than the final result with no signal that data is
  // partial.
  const peerJobsList = useQueries({
    queries: peerVideoIds.map((pid) => ({
      queryKey: ["video", pid, "jobs"] as const,
      queryFn: async (): Promise<JobRead[]> => [],
      enabled: false,
      staleTime: Infinity,
    })),
  });

  const ownVisionReady = ownJobs.some(
    (j) => j.kind === "vision" && j.status === "ready",
  );
  const ownVisionFailed = ownJobs.some(
    (j) => j.kind === "vision" && j.status === "failed",
  );
  const peersAllReady = peerVideoIds.every((_pid, i) => {
    const jobs = peerJobsList[i]?.data ?? [];
    return jobs.some((j) => j.kind === "vision" && j.status === "ready");
  });
  const anyPeerFailed = peerJobsList.some((entry) =>
    (entry.data ?? []).some((j) => j.kind === "vision" && j.status === "failed"),
  );

  const bands = useMemo(
    () => projectBandsForVideo(videoId, matches?.groups ?? [], videos),
    [videoId, matches, videos],
  );

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const stripRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = stripRef.current;
    if (!canvas) return;
    paintStrip(canvas, bands, durationSeconds);
    const ro = new ResizeObserver(() =>
      paintStrip(canvas, bands, durationSeconds),
    );
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [bands, durationSeconds]);

  if (peerVideoIds.length === 0) return null;
  if (ownVisionFailed) return null;
  if (!ownVisionReady || !peersAllReady) {
    // Show one combined "computing…" hint until *every* clip in the incident
    // has its vision (DINOv2) embedding populated; otherwise the strip would
    // lie about coverage in the gap between this video finishing and the
    // last peer. ``anyPeerFailed`` doesn't block: a failed peer just won't
    // contribute matches; we still render whatever's available from the rest.
    if (!anyPeerFailed) {
      return (
        <div className="text-xs text-ink-tertiary inline-flex items-center gap-1.5">
          <Sparkles size={11} className="opacity-60" />
          Computing scene similarities…
        </div>
      );
    }
  }
  if (bands.length === 0) return null;

  const partners = Array.from(
    bands.reduce((acc, b) => {
      if (!acc.has(b.partnerId))
        acc.set(b.partnerId, { color: b.partnerColor, label: b.partnerLabel });
      return acc;
    }, new Map<string, { color: string; label: string }>()),
  );

  const expandedBand = expandedId
    ? bands.find((b) => b.groupId === expandedId)
    : null;
  const partnerBands = expandedBand
    ? bands.filter((b) => b.partnerId === expandedBand.partnerId)
    : [];

  return (
    <div className="space-y-2" data-testid="match-summary">
      <Tooltip.Provider delayDuration={200}>
        <div className="flex items-center gap-3">
          <canvas
            ref={stripRef}
            onClick={(e) =>
              onCanvasClick(
                e,
                stripRef.current,
                bands,
                durationSeconds,
                setExpandedId,
              )
            }
            className={cn(
              "block flex-1 min-w-0 rounded border border-border cursor-pointer hover:border-ink-tertiary",
              "[background-image:repeating-linear-gradient(45deg,rgba(255,255,255,0.04)_0,rgba(255,255,255,0.04)_2px,transparent_2px,transparent_5px)]",
              "bg-card",
            )}
            style={{ height: STRIP_HEIGHT }}
            aria-label={`${bands.length} similar scenes across ${partners.length} other clips`}
            role="button"
          />
          <div className="shrink-0 text-xs text-ink-secondary leading-tight">
            <div className="font-medium inline-flex items-center gap-1">
              <Sparkles size={11} className="text-ink-tertiary" />
              {bands.length} similar
            </div>
            <div className="text-ink-tertiary">
              in {partners.length} {partners.length === 1 ? "clip" : "clips"}
            </div>
          </div>
          <div className="shrink-0 flex items-center gap-1">
            {partners.slice(0, 6).map(([id, info]) => (
              <Tooltip.Root key={id}>
                <Tooltip.Trigger asChild>
                  <span
                    className="inline-block w-1.5 h-1.5 rounded-full"
                    style={{ background: info.color }}
                    aria-label={info.label}
                  />
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content
                    side="top"
                    className="bg-card border border-border rounded px-2 py-1 text-xs text-ink-primary shadow-md max-w-xs truncate"
                  >
                    {info.label}
                    <Tooltip.Arrow className="fill-border" />
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            ))}
            {partners.length > 6 && (
              <span className="text-[10px] text-ink-tertiary ml-1">
                +{partners.length - 6}
              </span>
            )}
          </div>
        </div>
      </Tooltip.Provider>

      {expandedBand && partnerBands.length > 0 && (
        <ComparisonDrawer
          incidentId={incidentId}
          thisVideoId={videoId}
          partnerId={expandedBand.partnerId}
          partnerLabel={expandedBand.partnerLabel}
          partnerColor={expandedBand.partnerColor}
          bands={partnerBands}
          onClose={() => setExpandedId(null)}
        />
      )}
    </div>
  );
}

interface ComparisonDrawerProps {
  incidentId: string;
  thisVideoId: string;
  partnerId: string;
  partnerLabel: string;
  partnerColor: string;
  bands: ProjectedBand[];
  onClose: () => void;
}

function ComparisonDrawer({
  incidentId,
  thisVideoId,
  partnerId,
  partnerLabel,
  partnerColor,
  bands,
  onClose,
}: ComparisonDrawerProps) {
  const sorted = [...bands].sort((a, b) => b.similarity - a.similarity);
  return (
    <div className="border border-border rounded-md bg-card overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-border bg-panel">
        <div className="text-xs text-ink-secondary inline-flex items-center gap-2">
          <span
            className="inline-block w-2 h-2 rounded-full"
            style={{ background: partnerColor }}
          />
          Similar to{" "}
          <span className="font-medium text-ink-primary">{partnerLabel}</span>
        </div>
        <button
          onClick={onClose}
          className="text-xs text-ink-tertiary hover:text-ink-secondary"
          title="Close comparison"
        >
          Close ×
        </button>
      </div>
      <div className="px-3 py-2 text-[10px] text-ink-tertiary border-b border-border">
        Higher cosine similarity = more similar. Below ~0.7 may include false
        positives — verify visually before acting.
      </div>
      <ul className="divide-y divide-border">
        {sorted.map((b) => (
          <ComparisonRow
            key={b.groupId}
            incidentId={incidentId}
            thisVideoId={thisVideoId}
            partnerId={partnerId}
            band={b}
          />
        ))}
      </ul>
    </div>
  );
}

interface ComparisonRowProps {
  incidentId: string;
  thisVideoId: string;
  partnerId: string;
  band: ProjectedBand;
}

function ComparisonRow({
  incidentId,
  thisVideoId,
  partnerId,
  band,
}: ComparisonRowProps) {
  return (
    <li className="px-3 py-3 flex flex-col gap-2 sm:flex-row sm:items-stretch sm:gap-4">
      <div className="flex-1 flex items-center gap-3">
        <Thumbnail
          incidentId={incidentId}
          videoId={thisVideoId}
          seconds={band.thisStartSeconds}
          widthPx={120}
          className="rounded border border-border overflow-hidden shrink-0"
        />
        <div className="text-xs">
          <div className="text-ink-tertiary">This clip</div>
          <div className="font-mono text-ink-primary">
            {formatRange(band.thisStartSeconds, band.thisEndSeconds)}
          </div>
          <Link
            to={makeMatchLink(
              incidentId,
              thisVideoId,
              band.thisStartFrame,
              partnerId,
              band.otherStartFrame,
            )}
            className="text-accent hover:text-accent-dim inline-flex items-center gap-1 mt-1"
          >
            <ChevronRight size={11} />
            Open at {formatTimestamp(band.thisStartSeconds)}
          </Link>
        </div>
      </div>

      <div className="flex-1 flex items-center gap-3">
        <Thumbnail
          incidentId={incidentId}
          videoId={partnerId}
          seconds={band.otherStartSeconds}
          widthPx={120}
          className="rounded border border-border overflow-hidden shrink-0"
        />
        <div className="text-xs">
          <div className="text-ink-tertiary">Other clip</div>
          <div className="font-mono text-ink-primary">
            {formatRange(band.otherStartSeconds, band.otherEndSeconds)}
          </div>
          <Link
            to={makeMatchLink(
              incidentId,
              partnerId,
              band.otherStartFrame,
              thisVideoId,
              band.thisStartFrame,
            )}
            className="text-accent hover:text-accent-dim inline-flex items-center gap-1 mt-1"
          >
            <ChevronRight size={11} />
            Open at {formatTimestamp(band.otherStartSeconds)}
          </Link>
        </div>
      </div>

      <div className="text-[10px] text-ink-tertiary self-center sm:self-end font-mono shrink-0">
        similarity {band.similarity.toFixed(2)}
      </div>
    </li>
  );
}

export function makeMatchLink(
  incidentId: string,
  targetVideoId: string,
  targetFrame: number,
  sourceVideoId: string,
  sourceFrame: number,
): string {
  const params = new URLSearchParams({
    seek: String(Math.max(0, Math.floor(targetFrame))),
    sourceVideo: sourceVideoId,
    sourceFrame: String(Math.max(0, Math.floor(sourceFrame))),
  });
  return `/incidents/${incidentId}/videos/${targetVideoId}?${params.toString()}`;
}

function formatTimestamp(seconds: number): string {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0)
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatRange(start: number, end: number): string {
  if (Math.abs(end - start) < 0.5) return formatTimestamp(start);
  return `${formatTimestamp(start)} – ${formatTimestamp(end)}`;
}

/** Greedy lane assignment: each band goes in the lowest lane that has no
 *  overlap with any band already placed there. Returns a parallel array of
 *  lane indices and the total lane count actually used. */
export function assignLanes(bands: ProjectedBand[]): {
  laneOf: number[];
  laneCount: number;
} {
  const ends: number[] = []; // ends[i] = last x_end placed in lane i
  const laneOf: number[] = [];
  for (const b of bands) {
    let lane = -1;
    for (let i = 0; i < ends.length; i++) {
      if (b.thisStartSeconds >= ends[i]) {
        lane = i;
        break;
      }
    }
    if (lane === -1) {
      lane = ends.length;
      ends.push(0);
    }
    ends[lane] = Math.max(ends[lane], b.thisEndSeconds);
    laneOf.push(lane);
  }
  return { laneOf, laneCount: Math.max(1, ends.length) };
}

function paintStrip(
  canvas: HTMLCanvasElement,
  bands: ProjectedBand[],
  durationSeconds: number | null,
) {
  const cssWidth = canvas.clientWidth;
  if (cssWidth <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  const px = Math.round(cssWidth * dpr);
  const py = Math.round(STRIP_HEIGHT * dpr);
  if (canvas.width !== px || canvas.height !== py) {
    canvas.width = px;
    canvas.height = py;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, STRIP_HEIGHT);
  if (!durationSeconds || durationSeconds <= 0) return;

  // Stack overlapping bands into vertical lanes so two clips that share the
  // same seconds in this video remain visually distinguishable instead of
  // muddying into a single blended band. Cap at MAX_LANES — if more are
  // needed we paint the overflow into the last lane (rare; investigators
  // can still click any band to disambiguate via the comparison drawer).
  const MAX_LANES = 3;
  const sorted = [...bands].sort(
    (a, b) => a.thisStartSeconds - b.thisStartSeconds,
  );
  const { laneOf, laneCount } = assignLanes(sorted);
  const usableHeight = STRIP_HEIGHT - 4; // 2px top/bottom margin
  const visibleLanes = Math.min(laneCount, MAX_LANES);
  const laneHeight = usableHeight / visibleLanes;

  for (let i = 0; i < sorted.length; i++) {
    const b = sorted[i];
    const lane = Math.min(laneOf[i], MAX_LANES - 1);
    const x0 = (b.thisStartSeconds / durationSeconds) * cssWidth;
    const x1 = (b.thisEndSeconds / durationSeconds) * cssWidth;
    const w = Math.max(2, x1 - x0);
    const y = 2 + lane * laneHeight;
    ctx.fillStyle = b.partnerColor;
    ctx.globalAlpha = 0.45;
    ctx.fillRect(Math.floor(x0), y, w, Math.max(2, laneHeight - 1));
    ctx.globalAlpha = 1.0;
  }
}

function onCanvasClick(
  e: React.MouseEvent<HTMLCanvasElement>,
  canvas: HTMLCanvasElement | null,
  bands: ProjectedBand[],
  durationSeconds: number | null,
  setExpanded: (id: string | null) => void,
) {
  if (!canvas || !durationSeconds) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0) return;
  const x = e.clientX - rect.left;
  let hit: ProjectedBand | null = null;
  for (const b of bands) {
    const x0 = (b.thisStartSeconds / durationSeconds) * rect.width;
    const x1 = (b.thisEndSeconds / durationSeconds) * rect.width;
    if (x >= x0 - 3 && x <= x1 + 3) {
      hit = b;
      break;
    }
  }
  setExpanded(hit ? hit.groupId : null);
}
