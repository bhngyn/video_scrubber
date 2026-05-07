/**
 * Multi-lane sync timeline. Replaces the offset_frames text-input UX from the
 * old SyncReview with a visual editor:
 *
 *   - One lane per SyncMember, positioned at offset_frames / fps on a master
 *     ruler. Drag the lane to nudge its offset.
 *   - Click a marker on the reference lane, then a marker on a non-reference
 *     lane → SnapBanner appears in the second lane to confirm.
 *   - Pin any lane as the reference (its offset locks at 0).
 *   - Keyboard: arrow keys nudge the focused lane's offset (per-fps frames).
 */
import { forwardRef, useEffect, useMemo, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { useUpdateSyncMember } from "@/lib/queries";
import type { MarkerRead, SyncGroupRead, SyncMemberRead, VideoRead } from "@/lib/types";
import { usePlayhead } from "@/store/playhead";

import { SnapBanner } from "./SnapBanner";
import { SyncLane } from "./SyncLane";
import { computeSnapOffset } from "./syncMath";

interface Props {
  group: SyncGroupRead;
  videos: VideoRead[];
  /** Controlled anchor — drives playback/audio AND is the offset reference. */
  anchorMemberId: string | null;
  setAnchorMemberId: (memberId: string) => void;
  /** Controlled optimistic offsets (shared with the tile-drag surface above). */
  pendingOffsets: Record<string, number>;
  setPendingOffsets: React.Dispatch<
    React.SetStateAction<Record<string, number>>
  >;
  /** Controlled focused member id (shared with the tile-drag surface above). */
  focusedMemberId: string | null;
  setFocusedMemberId: (id: string | null) => void;
}

interface PendingSnap {
  refMember: SyncMemberRead;
  refMarker: MarkerRead;
  refFps: number;
  candidateMember: SyncMemberRead;
  candidateMarker: MarkerRead;
  candidateFps: number;
  proposedOffset: number;
}

export function MultiLaneSyncTimeline({
  group,
  videos,
  anchorMemberId,
  setAnchorMemberId,
  pendingOffsets,
  setPendingOffsets,
  focusedMemberId,
  setFocusedMemberId,
}: Props) {
  const updateMember = useUpdateSyncMember(group.id);

  // The lane timeline calls the anchor member the "reference"; same concept
  // as the tile-row's anchor, just a different surface.
  const referenceMemberId = anchorMemberId ?? group.members[0]?.id ?? "";

  // Selected landmark per lane (only one across the whole timeline at a time;
  // first click sets the reference candidate, second click triggers snap on
  // the other lane).
  const [selectedMarker, setSelectedMarker] = useState<{
    memberId: string;
    marker: MarkerRead;
  } | null>(null);
  const [pendingSnap, setPendingSnap] = useState<PendingSnap | null>(null);

  // Load markers for every member video.
  const markersQueries = useQueries({
    queries: group.members.map((m) => ({
      queryKey: ["video", m.video_id, "markers"],
      queryFn: () => api.get<MarkerRead[]>(`/api/videos/${m.video_id}/markers`),
      staleTime: 5_000,
    })),
  });
  const markersByVideoId = useMemo(() => {
    const map: Record<string, MarkerRead[]> = {};
    group.members.forEach((m, i) => {
      map[m.video_id] = markersQueries[i]?.data ?? [];
    });
    return map;
  }, [group.members, markersQueries]);

  const videoById = useMemo(() => {
    const m = new Map<string, VideoRead>();
    for (const v of videos) m.set(v.id, v);
    return m;
  }, [videos]);

  // Master ruler extent: from earliest-start to latest-end across all members.
  const { startSec, endSec } = useMemo(() => {
    let lo = 0;
    let hi = 1;
    for (const m of group.members) {
      const v = videoById.get(m.video_id);
      const fps = v?.fps ?? 30;
      const dur = v?.duration_seconds ?? 0;
      const offsetSec = (pendingOffsets[m.id] ?? m.offset_frames) / Math.max(1, fps);
      const memStart = offsetSec;
      const memEnd = offsetSec + dur;
      if (memStart < lo) lo = memStart;
      if (memEnd > hi) hi = memEnd;
    }
    return { startSec: lo, endSec: hi };
  }, [group.members, pendingOffsets, videoById]);

  // ---- Master playhead (master seconds) ----
  // The sync page shares its playhead with `usePlayhead` so the playback grid
  // below mirrors the scrub without a second source of truth.
  const playheadSec = usePlayhead((s) => s.seconds);
  const setPlayheadSec = (s: number) => usePlayhead.getState().setSeconds(s);
  const playheadDragRef = useRef<{ active: boolean }>({ active: false });

  // Pixel scale: target ~1080 px wide for the body when possible, but scale
  // proportionally to the master extent.
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(960);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setContainerWidth(el.clientWidth));
    ro.observe(el);
    setContainerWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const totalSec = Math.max(1, endSec - startSec);
  const pxPerSec = Math.max(2, (containerWidth - 16) / totalSec);

  // Master-time position where the current anchor's frame 0 lands. Plain
  // expression (not useMemo) so a missing dep can't ever leave it stale —
  // the compute is one find + a multiply, memoising it costs more than it
  // saves.
  const anchorMember = anchorMemberId
    ? group.members.find((x) => x.id === anchorMemberId)
    : null;
  let primaryAnchor: { leftPx: number; offsetSec: number } | null = null;
  if (anchorMember) {
    const v = videoById.get(anchorMember.video_id);
    const fps = Math.max(1, v?.fps ?? 30);
    const offsetFrames =
      pendingOffsets[anchorMember.id] ?? anchorMember.offset_frames;
    const offsetSec = offsetFrames / fps;
    primaryAnchor = { leftPx: (offsetSec - startSec) * pxPerSec, offsetSec };
  }

  // ------------- Marker click handler (snap workflow) -------------
  const handleMarkerClick = (memberId: string, marker: MarkerRead) => {
    setPendingSnap(null);
    if (memberId === referenceMemberId) {
      setSelectedMarker({ memberId, marker });
      return;
    }
    // Non-reference click: if we have a reference selection, propose snap.
    const refSel = selectedMarker;
    if (refSel && refSel.memberId === referenceMemberId) {
      const refMember = group.members.find((m) => m.id === refSel.memberId);
      const targetMember = group.members.find((m) => m.id === memberId);
      if (!refMember || !targetMember) return;
      const refVideo = videoById.get(refMember.video_id);
      const targetVideo = videoById.get(targetMember.video_id);
      const refFps = refVideo?.fps ?? 30;
      const targetFps = targetVideo?.fps ?? 30;
      const proposed = computeSnapOffset({
        fpsX: refFps,
        markerXFrame: refSel.marker.start_frame,
        offsetX: refMember.offset_frames,
        fpsY: targetFps,
        markerYFrame: marker.start_frame,
      });
      setPendingSnap({
        refMember,
        refMarker: refSel.marker,
        refFps,
        candidateMember: targetMember,
        candidateMarker: marker,
        candidateFps: targetFps,
        proposedOffset: proposed,
      });
    } else {
      // No reference selection yet — just highlight on this lane.
      setSelectedMarker({ memberId, marker });
    }
  };

  const cancelSnap = () => {
    setPendingSnap(null);
    setSelectedMarker(null);
  };

  const commitSnap = () => {
    if (!pendingSnap) return;
    updateMember.mutate(
      { id: pendingSnap.candidateMember.id, offset_frames: pendingSnap.proposedOffset },
      {
        onSuccess: () => {
          setPendingSnap(null);
          setSelectedMarker(null);
        },
      }
    );
  };

  // ------------- Drag-to-nudge -------------
  const onDragOffsetSeconds = (memberId: string, deltaSeconds: number) => {
    const member = group.members.find((m) => m.id === memberId);
    if (!member || memberId === referenceMemberId) return;
    const fps = videoById.get(member.video_id)?.fps ?? 30;
    const next = member.offset_frames + Math.round(deltaSeconds * fps);
    setPendingOffsets((prev) => ({ ...prev, [memberId]: next }));
  };
  const onCommitOffset = (memberId: string) => {
    const pending = pendingOffsets[memberId];
    if (pending == null) return;
    const member = group.members.find((m) => m.id === memberId);
    if (!member || pending === member.offset_frames) {
      setPendingOffsets((prev) => {
        const next = { ...prev };
        delete next[memberId];
        return next;
      });
      return;
    }
    updateMember.mutate(
      { id: memberId, offset_frames: pending },
      {
        onSettled: () => {
          setPendingOffsets((prev) => {
            const next = { ...prev };
            delete next[memberId];
            return next;
          });
        },
      }
    );
  };

  // ------------- Reset / pin -------------
  const onResetOffset = (memberId: string) => {
    if (memberId === referenceMemberId) return;
    const ok = window.confirm("Reset this lane's offset to 0?");
    if (!ok) return;
    updateMember.mutate({ id: memberId, offset_frames: 0 });
  };

  // ------------- Keyboard nudge on focused lane -------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!focusedMemberId) return;
      if (focusedMemberId === referenceMemberId) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const member = group.members.find((m) => m.id === focusedMemberId);
      if (!member) return;
      const fps = videoById.get(member.video_id)?.fps ?? 30;
      let step = 1;
      if (e.shiftKey) step = 10;
      if (e.altKey) step = Math.max(1, Math.round(fps));
      const sign = e.key === "ArrowRight" ? 1 : -1;
      const next = (pendingOffsets[focusedMemberId] ?? member.offset_frames) + sign * step;
      e.preventDefault();
      setPendingOffsets((prev) => ({ ...prev, [focusedMemberId]: next }));
      // Coalesce to a single PATCH after a short pause.
      window.clearTimeout(keyCommitRef.current);
      keyCommitRef.current = window.setTimeout(() => {
        const finalOffset = (pendingOffsets[focusedMemberId] ?? member.offset_frames) + sign * step;
        updateMember.mutate(
          { id: focusedMemberId, offset_frames: finalOffset },
          {
            onSettled: () => {
              setPendingOffsets((prev) => {
                const out = { ...prev };
                delete out[focusedMemberId];
                return out;
              });
            },
          }
        );
      }, 250);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedMemberId, referenceMemberId, group.members, videoById, pendingOffsets]);
  const keyCommitRef = useRef<number>(0);

  // ------------- Esc cancels snap candidate -------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelSnap();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ------------- Playhead scrub -------------
  // The ruler is the canonical x=0 reference, but the user can grab the
  // playhead from anywhere along its vertical extent (the line is thin so
  // we provide a wide, transparent hit-target that overlays it). Both entry
  // points share `xToMasterSec` keyed off `rulerRef`, so coordinates always
  // resolve against the same rect.
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const xToMasterSec = (clientX: number): number => {
    const host = rulerRef.current;
    if (!host) return startSec;
    const rect = host.getBoundingClientRect();
    const x = clientX - rect.left;
    return startSec + Math.max(0, x) / Math.max(0.001, pxPerSec);
  };
  const onScrubPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    setPlayheadSec(xToMasterSec(e.clientX));
    playheadDragRef.current.active = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onScrubPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!playheadDragRef.current.active) return;
    setPlayheadSec(xToMasterSec(e.clientX));
  };
  const onScrubPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!playheadDragRef.current.active) return;
    playheadDragRef.current.active = false;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  };

  return (
    <section className="bg-panel border-t border-border shrink-0">
      <div className="px-2 pt-2 pb-2" ref={containerRef}>
        <MasterRuler
          ref={rulerRef}
          startSec={startSec}
          endSec={endSec}
          pxPerSec={pxPerSec}
          onPointerDown={onScrubPointerDown}
          onPointerMove={onScrubPointerMove}
          onPointerUp={onScrubPointerUp}
        />
        <div className="relative space-y-1 pt-1">
          {/* Primary anchor — master-time position where the primary's frame 0 sits.
              Distinct from the cyan playhead so they read as different markers. */}
          {primaryAnchor && (
            <div
              className="absolute top-0 bottom-0 pointer-events-none z-10"
              style={{
                left: primaryAnchor.leftPx,
                width: 1,
                background: "rgba(244, 162, 97, 0.85)",
                boxShadow: "0 0 0 0.5px rgba(244,162,97,0.35)",
              }}
              title={`Primary anchor · ${primaryAnchor.offsetSec.toFixed(3)}s`}
            >
              <div
                className="absolute -left-[3px] -top-[3px] w-[7px] h-[7px] rounded-full"
                style={{ background: "rgba(244, 162, 97, 0.95)" }}
              />
            </div>
          )}
          {/* Playhead — a 1px cyan line for precision plus a wide transparent
              hit-target so the user can grab it from anywhere along its
              vertical extent (was hard to click at 1px). The diamond
              handle at the top acts as a visual grip. */}
          <div
            className="absolute top-0 bottom-0 z-20 cursor-ew-resize select-none touch-none"
            style={{
              left: (playheadSec - startSec) * pxPerSec - 7,
              width: 15,
            }}
            onPointerDown={onScrubPointerDown}
            onPointerMove={onScrubPointerMove}
            onPointerUp={onScrubPointerUp}
            onPointerCancel={onScrubPointerUp}
            role="slider"
            aria-label="Playhead — drag to scrub"
            aria-valuemin={Math.round(startSec * 1000)}
            aria-valuemax={Math.round(endSec * 1000)}
            aria-valuenow={Math.round(playheadSec * 1000)}
          >
            {/* the visible 1px line, centered in the 15px hit-extension */}
            <div
              className="absolute top-0 bottom-0 left-[7px] pointer-events-none"
              style={{
                width: 1,
                background: "#4cc9f0",
                boxShadow: "0 0 0 0.5px rgba(76,201,240,0.4)",
              }}
            />
            {/* fat grip diamond at the top — easy to grab visually */}
            <div
              className="absolute -top-1.5 left-[1px] w-[13px] h-[13px] rotate-45 bg-accent pointer-events-none"
              style={{
                borderRadius: 2,
                boxShadow: "0 0 0 1px rgba(0,0,0,0.5), 0 1px 2px rgba(0,0,0,0.4)",
              }}
            />
          </div>
          {group.members.map((m) => {
            const v = videoById.get(m.video_id);
            if (!v) return null;
            const fps = v.fps ?? 30;
            const offsetSec = (pendingOffsets[m.id] ?? m.offset_frames) / fps;
            const startOnMaster = offsetSec - startSec;
            const isReference = m.id === referenceMemberId;
            const isFocused = focusedMemberId === m.id;
            const selectedOnThisLane =
              selectedMarker && selectedMarker.memberId === m.id
                ? selectedMarker.marker.id
                : pendingSnap && pendingSnap.candidateMember.id === m.id
                  ? pendingSnap.candidateMarker.id
                  : null;
            const banner = pendingSnap && pendingSnap.candidateMember.id === m.id ? (
              <SnapBanner
                refMarkerLabel={pendingSnap.refMarker.label}
                refMarkerSeconds={pendingSnap.refMarker.start_seconds}
                proposedOffsetFrames={pendingSnap.proposedOffset}
                proposedFps={pendingSnap.candidateFps}
                onSnap={commitSnap}
                onCancel={cancelSnap}
                busy={updateMember.isPending}
              />
            ) : null;

            return (
              <div key={m.id} className="relative">
                <SyncLane
                  incidentId={group.incident_id}
                  video={v}
                  markers={markersByVideoId[v.id] ?? []}
                  offsetFrames={m.offset_frames}
                  pendingOffsetFrames={pendingOffsets[m.id] ?? null}
                  isReference={isReference}
                  isFocused={isFocused}
                  selectedMarkerId={selectedOnThisLane}
                  pxPerSec={pxPerSec}
                  startSecondsOnMaster={Math.max(0, startOnMaster)}
                  videoSeconds={v.duration_seconds ?? 0}
                  onFocus={() => setFocusedMemberId(m.id)}
                  onMarkerClick={(marker) => handleMarkerClick(m.id, marker)}
                  onPin={() => setAnchorMemberId(m.id)}
                  onResetOffset={() => onResetOffset(m.id)}
                  onDragOffsetSeconds={(d) => onDragOffsetSeconds(m.id, d)}
                  onCommitOffset={() => onCommitOffset(m.id)}
                />
                {banner}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Master ruler (HTML; minimal, just tick lines + labels every ~5 s)
// ---------------------------------------------------------------------------

const MasterRuler = forwardRef<
  HTMLDivElement,
  {
    startSec: number;
    endSec: number;
    pxPerSec: number;
    onPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerMove?: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerUp?: (e: React.PointerEvent<HTMLDivElement>) => void;
  }
>(function MasterRuler(
  { startSec, endSec, pxPerSec, onPointerDown, onPointerMove, onPointerUp },
  ref,
) {
  const totalSec = Math.max(0.001, endSec - startSec);
  const widthPx = totalSec * pxPerSec;
  const interval = pickInterval(totalSec, widthPx);
  const ticks: { x: number; label: string }[] = [];
  for (let t = Math.ceil(startSec / interval) * interval; t <= endSec; t += interval) {
    ticks.push({ x: (t - startSec) * pxPerSec, label: formatRulerLabel(t) });
  }
  return (
    <div
      ref={ref}
      className="relative h-7 mb-1 bg-card rounded border border-border cursor-ew-resize touch-none"
      style={{ width: widthPx }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {ticks.map((tk, i) => (
        <div
          key={i}
          className="absolute top-0 bottom-0 border-l border-border flex items-end pl-1 pointer-events-none"
          style={{ left: tk.x }}
        >
          <span className="text-[10px] font-mono text-ink-tertiary translate-y-[2px]">
            {tk.label}
          </span>
        </div>
      ))}
      {/* master t=0 guide */}
      {startSec <= 0 && endSec >= 0 && (
        <div
          className="absolute top-0 bottom-0 border-l border-accent-dim/60 pointer-events-none"
          style={{ left: -startSec * pxPerSec }}
        />
      )}
    </div>
  );
});

function pickInterval(totalSec: number, widthPx: number): number {
  // Aim for ~80 px between ticks.
  const targetTicks = Math.max(2, widthPx / 80);
  const raw = totalSec / targetTicks;
  const candidates = [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600];
  for (const c of candidates) if (c >= raw) return c;
  return 600;
}

function formatRulerLabel(seconds: number): string {
  const sign = seconds < 0 ? "-" : "";
  const s = Math.abs(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  if (h > 0) {
    return `${sign}${h}:${pad(m)}:${pad(sec)}`;
  }
  return `${sign}${m}:${pad(sec)}`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
