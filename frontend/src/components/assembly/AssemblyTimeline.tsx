/**
 * Multi-track assembly timeline editor.
 *
 * Each row is one track. Each clip sits at `sequence_start_frame` and spans
 * `source_out_frame - source_in_frame` frames. Clips are draggable (move),
 * resizable on left/right edges (trim source_in / source_out), and droppable
 * across tracks. Drag from the source-clips palette to add a new clip.
 *
 * Editing strategy: optimistic. Local "draft" position state during a drag,
 * commit via PATCH on pointerup. Validation is server-side; on 409 (overlap)
 * we revert.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import { Plus, Trash2 } from "lucide-react";

import { useThumbs } from "@/timeline/assets";
import {
  PlayheadCompareStrip,
  type CompareItem,
} from "@/components/preview/PlayheadCompareStrip";
import type {
  AssemblyRead,
  AssemblySegmentRead,
  VideoRead,
} from "@/lib/types";
import {
  useAddAssemblySegment,
  useAddAssemblySegmentFromMarker,
  useUpdateAssemblySegment,
} from "@/lib/queries";
import { hueForVideo } from "./colors";
import { DRAG_MIME, type DragPayload } from "./SourceClipsPalette";

const TRACK_HEIGHT = 64;
const RULER_HEIGHT = 24;
const GUTTER_WIDTH = 56;
const EDGE_HIT = 6;

interface Props {
  assembly: AssemblyRead;
  videos: VideoRead[];
  selectedSegmentId: string | null;
  onSelectSegment: (id: string | null) => void;
}

export function AssemblyTimeline({
  assembly,
  videos,
  selectedSegmentId,
  onSelectSegment,
}: Props) {
  const fps = assembly.frame_rate || 30;
  const addFromMarker = useAddAssemblySegmentFromMarker(assembly.id);
  const addRaw = useAddAssemblySegment(assembly.id);
  const updateSegment = useUpdateAssemblySegment(assembly.id);

  const videoById = useMemo(() => {
    const m = new Map<string, VideoRead>();
    for (const v of videos) m.set(v.id, v);
    return m;
  }, [videos]);

  // Tracks in the editor: union of (segment.track_index) ∪ defaults [0..2]
  // ∪ any extra tracks the user has added with the "+" button. We store an
  // explicit floor so that "Add track" can reveal an empty V3, V4, … even
  // before any clip lands on it.
  const [trackFloor, setTrackFloor] = useState(2);
  const tracks = useMemo(() => {
    const set = new Set<number>();
    for (let i = 0; i <= trackFloor; i += 1) set.add(i);
    for (const s of assembly.segments) set.add(s.track_index);
    return Array.from(set).sort((a, b) => a - b);
  }, [assembly.segments, trackFloor]);
  // If a clip is dragged onto a track index above the current floor, raise it.
  useEffect(() => {
    let highest = trackFloor;
    for (const s of assembly.segments) {
      if (s.track_index > highest) highest = s.track_index;
    }
    if (highest > trackFloor) setTrackFloor(highest);
  }, [assembly.segments, trackFloor]);
  const onAddTrack = () => setTrackFloor((n) => n + 1);
  const onRemoveTrack = (idx: number) => {
    // Only remove the highest track and only if it's empty.
    if (idx !== trackFloor) return;
    if (assembly.segments.some((s) => s.track_index === idx)) return;
    if (trackFloor <= 0) return;
    setTrackFloor((n) => Math.max(0, n - 1));
  };

  // Total assembly extent (in frames) — used to size the canvas.
  const extent = useMemo(() => {
    let e = 0;
    for (const s of assembly.segments) {
      const dur = s.source_out_frame - s.source_in_frame;
      const end = s.sequence_start_frame + dur;
      if (end > e) e = end;
    }
    // Always show at least 60 s of headroom past the last clip.
    return Math.max(e + Math.round(fps * 60), Math.round(fps * 60));
  }, [assembly.segments, fps]);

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

  const usableWidth = Math.max(200, containerWidth - GUTTER_WIDTH - 16);
  const pxPerFrame = usableWidth / Math.max(1, extent);

  // ---- Playhead (master frame) ----
  const [playheadFrame, setPlayheadFrame] = useState(0);
  const playheadDragRef = useRef<{ active: boolean }>({ active: false });
  // Keyboard nudge of the playhead when no clip is selected.
  useEffect(() => {
    if (selectedSegmentId != null) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable))
        return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      let step = 1;
      if (e.shiftKey) step = 10;
      if (e.altKey) step = Math.max(1, Math.round(fps));
      const sign = e.key === "ArrowRight" ? 1 : -1;
      e.preventDefault();
      setPlayheadFrame((p) => Math.max(0, Math.min(extent, p + sign * step)));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedSegmentId, fps, extent]);
  const xToFrame = (clientX: number, host: HTMLElement): number => {
    const rect = host.getBoundingClientRect();
    const x = clientX - rect.left - GUTTER_WIDTH;
    if (x < 0) return 0;
    return Math.max(0, Math.min(extent, Math.round(x / Math.max(0.001, pxPerFrame))));
  };
  // Playhead scrub handlers — bound to the *ruler* and the grip only.
  // Earlier these lived on the whole `data-playhead-host` container, which
  // meant clicks on clips (or the gaps between them) were picked up as
  // playhead scrubs whenever the clip's own pointerdown didn't catch
  // first. That made small clips effectively unselectable. Restricting
  // scrubbing to the ruler/grip removes the conflict completely.
  const beginPlayheadScrub = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const host = (e.currentTarget as HTMLElement).closest(
      "[data-playhead-host]",
    ) as HTMLElement | null;
    if (!host) return;
    setPlayheadFrame(xToFrame(e.clientX, host));
    playheadDragRef.current.active = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const continuePlayheadScrub = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!playheadDragRef.current.active) return;
    const host = (e.currentTarget as HTMLElement).closest(
      "[data-playhead-host]",
    ) as HTMLElement | null;
    if (!host) return;
    setPlayheadFrame(xToFrame(e.clientX, host));
  };
  const endPlayheadScrub = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!playheadDragRef.current.active) return;
    playheadDragRef.current.active = false;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // Capture may have already been released (e.g. pointercancel raced).
    }
  };

  // Compare-strip items: one per clip overlapping the playhead.
  const compareItems = useMemo<CompareItem[]>(() => {
    const out: CompareItem[] = [];
    const overlapping = assembly.segments
      .filter((s) => {
        const dur = s.source_out_frame - s.source_in_frame;
        return (
          playheadFrame >= s.sequence_start_frame &&
          playheadFrame < s.sequence_start_frame + dur
        );
      })
      .sort((a, b) => a.track_index - b.track_index);
    for (const s of overlapping) {
      const v = videoById.get(s.video_id);
      const sourceFrameOffset = playheadFrame - s.sequence_start_frame;
      const sourceFrame = s.source_in_frame + sourceFrameOffset;
      const hue = hueForVideo(s.video_id);
      out.push({
        key: s.id,
        incidentId: assembly.incident_id,
        videoId: s.video_id,
        sourceFrame,
        sourceFps: v?.fps ?? fps,
        label: `V${s.track_index} · ${v?.original_filename ?? s.video_id.slice(0, 8)}`,
        accentColor: hue.border,
      });
    }
    return out;
  }, [assembly, playheadFrame, videoById, fps]);

  // Local pending edits for a segment being dragged/resized.
  const [draft, setDraft] = useState<{
    id: string;
    sequence_start_frame: number;
    source_in_frame: number;
    source_out_frame: number;
    track_index: number;
  } | null>(null);

  type DragMode = "move" | "trim-left" | "trim-right";
  const dragRef = useRef<{
    mode: DragMode;
    startX: number;
    startY: number;
    startSeg: AssemblySegmentRead;
  } | null>(null);

  const onClipPointerDown = (
    e: React.PointerEvent,
    seg: AssemblySegmentRead,
    mode: DragMode
  ) => {
    e.stopPropagation();
    onSelectSegment(seg.id);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startSeg: seg,
    };
    setDraft({
      id: seg.id,
      sequence_start_frame: seg.sequence_start_frame,
      source_in_frame: seg.source_in_frame,
      source_out_frame: seg.source_out_frame,
      track_index: seg.track_index,
    });
  };

  const onClipPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    e.stopPropagation();
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const dxFrames = Math.round(dx / Math.max(0.001, pxPerFrame));
    const seg = d.startSeg;
    const v = videoById.get(seg.video_id);
    const sourceLength = v?.frame_count ?? Infinity;
    if (d.mode === "move") {
      const newStart = Math.max(0, seg.sequence_start_frame + dxFrames);
      // Determine new track from vertical movement.
      const trackDelta = Math.round(dy / TRACK_HEIGHT);
      const newTrack = Math.max(0, seg.track_index + trackDelta);
      setDraft({
        id: seg.id,
        sequence_start_frame: newStart,
        source_in_frame: seg.source_in_frame,
        source_out_frame: seg.source_out_frame,
        track_index: newTrack,
      });
    } else if (d.mode === "trim-left") {
      const newIn = Math.max(
        0,
        Math.min(seg.source_out_frame - 1, seg.source_in_frame + dxFrames)
      );
      // Keep sequence end fixed: shift sequence_start_frame to compensate.
      const startShift = newIn - seg.source_in_frame;
      setDraft({
        id: seg.id,
        sequence_start_frame: Math.max(0, seg.sequence_start_frame + startShift),
        source_in_frame: newIn,
        source_out_frame: seg.source_out_frame,
        track_index: seg.track_index,
      });
    } else {
      const newOut = Math.max(
        seg.source_in_frame + 1,
        Math.min(sourceLength, seg.source_out_frame + dxFrames)
      );
      setDraft({
        id: seg.id,
        sequence_start_frame: seg.sequence_start_frame,
        source_in_frame: seg.source_in_frame,
        source_out_frame: newOut,
        track_index: seg.track_index,
      });
    }
  };

  const onClipPointerUp = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    dragRef.current = null;
    if (!draft) return;
    const seg = d.startSeg;
    const noChange =
      draft.sequence_start_frame === seg.sequence_start_frame &&
      draft.source_in_frame === seg.source_in_frame &&
      draft.source_out_frame === seg.source_out_frame &&
      draft.track_index === seg.track_index;
    if (noChange) {
      setDraft(null);
      return;
    }
    updateSegment.mutate(
      {
        id: seg.id,
        patch: {
          sequence_start_frame: draft.sequence_start_frame,
          source_in_frame: draft.source_in_frame,
          source_out_frame: draft.source_out_frame,
          track_index: draft.track_index,
        },
      },
      {
        onSettled: () => setDraft(null),
        onError: (err: unknown) => {
          // Revert. The status will be refreshed on next assembly load.
          // The error message includes the 409 overlap hint.
          window.alert(
            err instanceof Error ? err.message : "Failed to move segment."
          );
        },
      }
    );
  };

  // Drop a payload from the palette onto a track.
  // We always call preventDefault on dragover so Safari accepts the drop:
  // Safari hides custom MIME types from `dataTransfer.types` during dragover
  // (only exposing them on the actual `drop` event), so a strict
  // `types.includes(DRAG_MIME)` check would silently reject every drag from
  // the palette in Safari. The `drop` handler still validates the payload
  // and bails on garbage, so accepting "any" drag here is safe.
  const onTrackDragOver = (e: DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const onTrackDrop = (e: DragEvent, trackIndex: number) => {
    e.preventDefault();
    const raw = e.dataTransfer.getData(DRAG_MIME);
    if (!raw) return;
    let payload: DragPayload;
    try {
      payload = JSON.parse(raw) as DragPayload;
    } catch {
      return;
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.clientX - rect.left;
    const dropFrame = Math.max(0, Math.round(x / Math.max(0.001, pxPerFrame)));

    if (payload.kind === "marker") {
      addFromMarker.mutate(
        {
          marker_id: payload.marker_id,
          track_index: trackIndex,
          sequence_start_frame: dropFrame,
        },
        {
          onError: (err: unknown) => {
            window.alert(
              err instanceof Error ? err.message : "Failed to add segment."
            );
          },
        }
      );
    } else {
      addRaw.mutate(
        {
          video_id: payload.video_id,
          source_in_frame: 0,
          source_out_frame: payload.frame_count,
          track_index: trackIndex,
          sequence_start_frame: dropFrame,
          label: payload.label,
        },
        {
          onError: (err: unknown) => {
            window.alert(
              err instanceof Error ? err.message : "Failed to add segment."
            );
          },
        }
      );
    }
  };

  return (
    <div className="bg-page flex-1 flex flex-col overflow-hidden">
      {/* Compare strip — preview tile per track that has a clip at the playhead. */}
      <div className="border-b border-border bg-panel">
        <div className="px-3 py-1 text-[11px] uppercase tracking-wider text-ink-tertiary flex items-center gap-3">
          <span>Compare at playhead</span>
          <span className="font-mono text-ink-secondary">
            f{playheadFrame} · {fmtPlayheadSeconds(playheadFrame, fps)}
          </span>
          {compareItems.length === 0 && (
            <span className="text-ink-tertiary">
              · click on the timeline to scrub
            </span>
          )}
        </div>
        <PlayheadCompareStrip
          items={compareItems}
          emptyHint="No clips at this position. Drag the playhead line over a clip on the timeline."
        />
      </div>

      <div
        ref={containerRef}
        className="flex-1 overflow-auto"
        onClick={() => onSelectSegment(null)}
      >
        <div
          data-playhead-host
          className="relative"
          style={{ width: GUTTER_WIDTH + usableWidth + 16 }}
        >
          <Ruler
            extent={extent}
            fps={fps}
            pxPerFrame={pxPerFrame}
            gutterWidth={GUTTER_WIDTH}
            width={usableWidth}
            onScrubStart={beginPlayheadScrub}
            onScrubMove={continuePlayheadScrub}
            onScrubEnd={endPlayheadScrub}
          />
          {/* Playhead line spanning the tracks region. The line itself stays
              pointer-events:none so it doesn't block clicks on the clips it
              crosses; only the grip at the top is grabbable. */}
          <div
            className="absolute pointer-events-none z-20"
            style={{
              left: GUTTER_WIDTH + playheadFrame * pxPerFrame,
              top: 0,
              bottom: 0,
              width: 1,
              background: "#4cc9f0",
              boxShadow: "0 0 0 0.5px rgba(76,201,240,0.4)",
            }}
          >
            <div
              data-playhead-grip
              className="absolute -left-2 -top-1 w-4 h-4 rotate-45 bg-accent cursor-ew-resize"
              style={{
                borderRadius: 2,
                pointerEvents: "auto",
                touchAction: "none",
              }}
              onPointerDown={(e) => {
                e.stopPropagation();
                beginPlayheadScrub(e);
              }}
              onPointerMove={(e) => {
                if (!playheadDragRef.current.active) return;
                e.stopPropagation();
                continuePlayheadScrub(e);
              }}
              onPointerUp={(e) => {
                if (!playheadDragRef.current.active) return;
                e.stopPropagation();
                endPlayheadScrub(e);
              }}
              onPointerCancel={(e) => {
                if (!playheadDragRef.current.active) return;
                endPlayheadScrub(e);
              }}
              title="Drag to scrub the playhead"
            />
          </div>
          {tracks.map((trackIndex) => {
          const segs = assembly.segments.filter(
            (s) => s.track_index === trackIndex
          );
          const isEmptyTopTrack =
            trackIndex === trackFloor && segs.length === 0 && trackFloor > 0;
          return (
            <TrackRow
              key={trackIndex}
              trackIndex={trackIndex}
              gutterWidth={GUTTER_WIDTH}
              width={usableWidth}
              onRemove={isEmptyTopTrack ? () => onRemoveTrack(trackIndex) : undefined}
            >
              <div
                className="absolute inset-0"
                onDragOver={onTrackDragOver}
                onDrop={(e) => onTrackDrop(e, trackIndex)}
              >
                {segs.map((seg) => {
                  const v = videoById.get(seg.video_id);
                  const draftFor =
                    draft && draft.id === seg.id ? draft : null;
                  const start = draftFor
                    ? draftFor.sequence_start_frame
                    : seg.sequence_start_frame;
                  const inF = draftFor ? draftFor.source_in_frame : seg.source_in_frame;
                  const outF = draftFor
                    ? draftFor.source_out_frame
                    : seg.source_out_frame;
                  // Hide the original card when dragging it to a new track.
                  if (
                    draftFor &&
                    draftFor.track_index !== trackIndex
                  ) {
                    return null;
                  }
                  return (
                    <ClipCard
                      key={seg.id}
                      seg={seg}
                      videoLabel={v?.original_filename ?? seg.video_id.slice(0, 8)}
                      videoFps={v?.fps ?? fps}
                      incidentId={assembly.incident_id}
                      sequenceStartFrame={start}
                      sourceInFrame={inF}
                      sourceOutFrame={outF}
                      pxPerFrame={pxPerFrame}
                      fps={fps}
                      isSelected={selectedSegmentId === seg.id}
                      onPointerDown={onClipPointerDown}
                      onPointerMove={onClipPointerMove}
                      onPointerUp={onClipPointerUp}
                    />
                  );
                })}
                {/* If a clip is being moved to this track, draw a ghost here. */}
                {draft &&
                  draft.track_index === trackIndex &&
                  !segs.some((s) => s.id === draft.id) && (
                    <GhostClip
                      sequenceStartFrame={draft.sequence_start_frame}
                      sourceInFrame={draft.source_in_frame}
                      sourceOutFrame={draft.source_out_frame}
                      pxPerFrame={pxPerFrame}
                      videoId={
                        assembly.segments.find((s) => s.id === draft.id)?.video_id ?? ""
                      }
                    />
                  )}
              </div>
            </TrackRow>
          );
        })}
          {/* "+ Add track" affordance */}
          <div
            className="relative border-b border-border bg-page/40"
            style={{ height: 28 }}
          >
            <div
              data-track-gutter
              className="absolute left-0 top-0 bottom-0 border-r border-border bg-card"
              style={{ width: GUTTER_WIDTH }}
            />
            <button
              onClick={(e) => {
                e.stopPropagation();
                onAddTrack();
              }}
              className="absolute inset-y-0 inline-flex items-center gap-1.5 px-2.5 text-xs text-ink-secondary hover:text-ink-primary hover:bg-card transition-colors rounded"
              style={{ left: GUTTER_WIDTH + 4 }}
              title="Add a new video track"
            >
              <Plus size={12} /> Add track (V{trackFloor + 1})
            </button>
          </div>
          {assembly.segments.length === 0 && (
            <div
              className="absolute pointer-events-none text-ink-tertiary text-xs"
              style={{
                left: GUTTER_WIDTH + 16,
                top: RULER_HEIGHT + 12,
              }}
            >
              Drag a marker from the left to add your first clip.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function fmtPlayheadSeconds(frame: number, fps: number): string {
  const s = frame / Math.max(1, fps);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.floor((s - Math.floor(s)) * 100);
  return `${m}:${String(sec).padStart(2, "0")}.${String(ms).padStart(2, "0")}`;
}

function Ruler({
  extent,
  fps,
  pxPerFrame,
  gutterWidth,
  width,
  onScrubStart,
  onScrubMove,
  onScrubEnd,
}: {
  extent: number;
  fps: number;
  pxPerFrame: number;
  gutterWidth: number;
  width: number;
  onScrubStart?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onScrubMove?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onScrubEnd?: (e: React.PointerEvent<HTMLDivElement>) => void;
}) {
  const totalSec = extent / Math.max(1, fps);
  const target = Math.max(2, width / 80);
  const candidates = [0.5, 1, 2, 5, 10, 30, 60, 120, 300];
  let interval = candidates[candidates.length - 1];
  for (const c of candidates) {
    if (c >= totalSec / target) {
      interval = c;
      break;
    }
  }
  const ticks: { x: number; label: string }[] = [];
  for (let t = 0; t <= totalSec; t += interval) {
    ticks.push({
      x: gutterWidth + t * fps * pxPerFrame,
      label: formatRulerLabel(t),
    });
  }
  return (
    <div
      className="sticky top-0 z-10 h-6 bg-card border-b border-border cursor-ew-resize"
      style={{ height: RULER_HEIGHT, touchAction: "none" }}
      onPointerDown={onScrubStart}
      onPointerMove={onScrubMove}
      onPointerUp={onScrubEnd}
      onPointerCancel={onScrubEnd}
    >
      {ticks.map((t, i) => (
        <div
          key={i}
          className="absolute top-0 bottom-0 border-l border-border flex items-end pl-1 pointer-events-none"
          style={{ left: t.x }}
        >
          <span className="text-[10px] font-mono text-ink-tertiary translate-y-[2px]">
            {t.label}
          </span>
        </div>
      ))}
    </div>
  );
}

function TrackRow({
  trackIndex,
  gutterWidth,
  width,
  children,
  onRemove,
}: {
  trackIndex: number;
  gutterWidth: number;
  width: number;
  children: React.ReactNode;
  onRemove?: () => void;
}) {
  return (
    <div
      className="relative border-b border-border bg-panel/50 group"
      style={{ height: TRACK_HEIGHT }}
    >
      {/* Track gutter label */}
      <div
        data-track-gutter
        className="absolute left-0 top-0 bottom-0 flex items-center px-2 border-r border-border bg-card gap-1"
        style={{ width: gutterWidth }}
      >
        <span className="text-xs font-mono text-ink-secondary uppercase">
          V{trackIndex}
        </span>
        {onRemove && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            title="Remove this empty track"
            className="opacity-0 group-hover:opacity-100 ml-auto text-ink-tertiary hover:text-status-failed transition-opacity"
          >
            <Trash2 size={11} />
          </button>
        )}
      </div>
      {/* Clip area */}
      <div
        className="absolute top-0 bottom-0"
        style={{ left: gutterWidth, width }}
      >
        {children}
      </div>
    </div>
  );
}

function ClipCard({
  seg,
  videoLabel,
  videoFps,
  incidentId,
  sequenceStartFrame,
  sourceInFrame,
  sourceOutFrame,
  pxPerFrame,
  fps,
  isSelected,
  onPointerDown,
  onPointerMove,
  onPointerUp,
}: {
  seg: AssemblySegmentRead;
  videoLabel: string;
  videoFps: number;
  incidentId: string;
  sequenceStartFrame: number;
  sourceInFrame: number;
  sourceOutFrame: number;
  pxPerFrame: number;
  fps: number;
  isSelected: boolean;
  onPointerDown: (
    e: React.PointerEvent,
    seg: AssemblySegmentRead,
    mode: "move" | "trim-left" | "trim-right"
  ) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: (e: React.PointerEvent) => void;
}) {
  const dur = sourceOutFrame - sourceInFrame;
  const left = sequenceStartFrame * pxPerFrame;
  const width = Math.max(8, dur * pxPerFrame);
  const cardHeight = TRACK_HEIGHT - 8;
  const hue = hueForVideo(seg.video_id);
  return (
    <div
      data-clip-id={seg.id}
      className={
        "absolute top-1 rounded border cursor-grab active:cursor-grabbing select-none overflow-hidden " +
        (isSelected ? "ring-1 ring-accent" : "")
      }
      style={{
        left,
        width,
        height: cardHeight,
        background: hue.bg,
        borderColor: hue.border,
      }}
      onPointerDown={(e) => onPointerDown(e, seg, "move")}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Thumbnail content (behind text). */}
      <ClipThumbStrip
        incidentId={incidentId}
        videoId={seg.video_id}
        videoFps={videoFps}
        sourceInFrame={sourceInFrame}
        sourceOutFrame={sourceOutFrame}
        widthPx={width}
        heightPx={cardHeight}
      />
      {/* Trim handles */}
      <div
        onPointerDown={(e) => {
          e.stopPropagation();
          onPointerDown(e, seg, "trim-left");
        }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="absolute left-0 top-0 bottom-0 cursor-ew-resize hover:bg-accent/40"
        style={{ width: EDGE_HIT }}
      />
      <div
        onPointerDown={(e) => {
          e.stopPropagation();
          onPointerDown(e, seg, "trim-right");
        }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="absolute right-0 top-0 bottom-0 cursor-ew-resize hover:bg-accent/40"
        style={{ width: EDGE_HIT }}
      />
      {/* Body label — sits in a translucent gradient strip at the top so the
          thumbnail underneath stays readable. */}
      <div className="absolute inset-x-0 top-0 px-2 py-1 bg-gradient-to-b from-page/85 to-transparent pointer-events-none">
        <div className="text-[11px] font-medium text-ink-primary truncate">
          {seg.label || videoLabel}
        </div>
      </div>
      <div className="absolute inset-x-0 bottom-0 px-2 py-0.5 bg-gradient-to-t from-page/80 to-transparent pointer-events-none">
        <div className="text-[10px] font-mono text-ink-secondary truncate">
          [{sourceInFrame}–{sourceOutFrame}] · {fps > 0 ? (dur / fps).toFixed(2) : "?"}s
        </div>
      </div>
    </div>
  );
}

function ClipThumbStrip({
  incidentId,
  videoId,
  videoFps,
  sourceInFrame,
  sourceOutFrame,
  widthPx,
  heightPx,
}: {
  incidentId: string;
  videoId: string;
  videoFps: number;
  sourceInFrame: number;
  sourceOutFrame: number;
  widthPx: number;
  heightPx: number;
}) {
  const { data: thumbs, isLoading, isError } = useThumbs(
    incidentId,
    videoId,
    "1s",
    true
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !thumbs) return;
    const dpr = window.devicePixelRatio || 1;
    const cssW = Math.max(1, Math.round(widthPx));
    const cssH = Math.max(1, Math.round(heightPx));
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
      canvas.width = cssW * dpr;
      canvas.height = cssH * dpr;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0a0a0c";
    ctx.fillRect(0, 0, cssW, cssH);

    const dur = Math.max(1, sourceOutFrame - sourceInFrame);
    const { manifest, image, tileIndexForFrame } = thumbs;
    const tileAspect = manifest.tile_w / Math.max(1, manifest.tile_h);
    const drawW = cssH * tileAspect;
    if (drawW <= 0) return;
    const totalTiles = Math.max(1, Math.floor(cssW / drawW));
    for (let i = 0; i <= totalTiles; i += 1) {
      const frameOffset = (i / totalTiles) * dur;
      const sourceFrame = sourceInFrame + Math.floor(frameOffset);
      const tileIdx = tileIndexForFrame(sourceFrame, videoFps);
      const sx = (tileIdx % manifest.cols) * manifest.tile_w;
      const sy = Math.floor(tileIdx / manifest.cols) * manifest.tile_h;
      ctx.drawImage(
        image,
        sx,
        sy,
        manifest.tile_w,
        manifest.tile_h,
        i * drawW,
        0,
        drawW,
        cssH
      );
    }
  }, [thumbs, widthPx, heightPx, sourceInFrame, sourceOutFrame, videoFps]);

  return (
    <>
      <canvas
        ref={canvasRef}
        style={{ width: widthPx, height: heightPx }}
        className="absolute inset-0 block bg-page pointer-events-none"
      />
      {!thumbs && (
        <div className="absolute inset-0 flex items-center justify-center text-[10px] text-ink-tertiary pointer-events-none">
          {isError
            ? "thumbnails unavailable"
            : isLoading
              ? "loading…"
              : ""}
        </div>
      )}
    </>
  );
}

function GhostClip({
  sequenceStartFrame,
  sourceInFrame,
  sourceOutFrame,
  pxPerFrame,
  videoId,
}: {
  sequenceStartFrame: number;
  sourceInFrame: number;
  sourceOutFrame: number;
  pxPerFrame: number;
  videoId: string;
}) {
  const dur = sourceOutFrame - sourceInFrame;
  const left = sequenceStartFrame * pxPerFrame;
  const width = Math.max(8, dur * pxPerFrame);
  const hue = hueForVideo(videoId);
  return (
    <div
      className="absolute top-1 rounded border border-dashed pointer-events-none opacity-50"
      style={{
        left,
        width,
        height: TRACK_HEIGHT - 8,
        background: hue.bg,
        borderColor: hue.border,
      }}
    />
  );
}

function formatRulerLabel(seconds: number): string {
  const s = Math.abs(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  if (h > 0) return `${h}:${pad(m)}:${pad(sec)}`;
  return `${m}:${pad(sec)}`;
}
function pad(n: number): string {
  return String(n).padStart(2, "0");
}

