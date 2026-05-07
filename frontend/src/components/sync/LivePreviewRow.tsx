/**
 * Single horizontal row of live <video> tiles, one per sync member, all driven
 * by the shared playhead with their per-member offset_frames.
 *
 * The **anchor** tile is unmuted, drives the master playhead via timeupdate,
 * and is the master-time reference (its offset stays put while others move
 * relative to it). Click the pin to swap which tile is the anchor.
 *
 * Drag horizontally on a non-anchor tile body to nudge that camera's offset:
 * 1 px = 1 frame. Shift = ×10 frames per pixel, Alt = ×fps. Live preview
 * during the gesture; PATCH commits on pointerup.
 */
import { useEffect, useRef, useState } from "react";
import { Pin } from "lucide-react";

import { hueForVideo } from "@/components/assembly/colors";
import { useUpdateSyncMember } from "@/lib/queries";
import type { SyncGroupRead, VideoRead } from "@/lib/types";
import { usePlayhead } from "@/store/playhead";
import { proxyUrl } from "@/timeline/assets";
import { formatOffsetSeconds } from "./syncMath";

interface Props {
  group: SyncGroupRead;
  videos: VideoRead[];
  anchorMemberId: string | null;
  setAnchorMemberId: (memberId: string) => void;
  videoRefs: React.MutableRefObject<(HTMLVideoElement | null)[]>;
  pendingOffsets: Record<string, number>;
  setPendingOffsets: React.Dispatch<
    React.SetStateAction<Record<string, number>>
  >;
  focusedMemberId: string | null;
  setFocusedMemberId: (id: string | null) => void;
}

export function LivePreviewRow({
  group,
  videos,
  anchorMemberId,
  setAnchorMemberId,
  videoRefs,
  pendingOffsets,
  setPendingOffsets,
  focusedMemberId,
  setFocusedMemberId,
}: Props) {
  const updateMember = useUpdateSyncMember(group.id);
  const anchorIdx = group.members.findIndex((m) => m.id === anchorMemberId);
  const safeAnchorIdx = anchorIdx >= 0 ? anchorIdx : 0;
  const masterFps = videos[safeAnchorIdx]?.fps ?? 30;

  const dragRef = useRef<
    Record<string, { startX: number; baselineFrames: number; lastNext: number }>
  >({});
  const [draggingId, setDraggingId] = useState<string | null>(null);

  // Drive secondary videos from the playhead; honor pendingOffsets so a
  // mid-drag tile follows the user's hand in real time.
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const ph = usePlayhead.getState();
      group.members.forEach((m, i) => {
        const v = videoRefs.current[i];
        if (!v) return;
        const vid = videos[i];
        if (!vid) return;
        if (i === safeAnchorIdx) return;
        const fps = vid.fps ?? masterFps;
        const offset = pendingOffsets[m.id] ?? m.offset_frames;
        const targetSec = ph.seconds - offset / fps;
        const tolerance = 1 / Math.max(1, fps);
        if (!ph.playing && Math.abs(v.currentTime - targetSec) > tolerance / 2) {
          v.currentTime = Math.max(0, targetSec);
        } else if (ph.playing && Math.abs(v.currentTime - targetSec) > tolerance) {
          v.currentTime = Math.max(0, targetSec);
        }
        if (ph.playing && v.paused) void v.play().catch(() => {});
        else if (!ph.playing && !v.paused) v.pause();
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [group, videos, safeAnchorIdx, masterFps, videoRefs, pendingOffsets]);

  // Bind anchor <video> events so it drives the master playhead.
  useEffect(() => {
    const v = videoRefs.current[safeAnchorIdx];
    if (!v) return;
    const onTime = () => usePlayhead.getState().setSeconds(v.currentTime);
    const onPlay = () => usePlayhead.getState().setPlaying(true);
    const onPause = () => usePlayhead.getState().setPlaying(false);
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    return () => {
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
    };
  }, [safeAnchorIdx, videos.length, videoRefs]);

  const onTileFocus = (memberId: string) => setFocusedMemberId(memberId);

  const onPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    memberId: string,
    isAnchor: boolean,
  ) => {
    if (isAnchor) return;
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("[data-no-drag]")) return;
    const member = group.members.find((m) => m.id === memberId);
    if (!member) return;
    const baseline = pendingOffsets[memberId] ?? member.offset_frames;
    dragRef.current[memberId] = {
      startX: e.clientX,
      baselineFrames: baseline,
      lastNext: baseline,
    };
    setDraggingId(memberId);
    setFocusedMemberId(memberId);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (
    e: React.PointerEvent<HTMLDivElement>,
    memberId: string,
  ) => {
    const drag = dragRef.current[memberId];
    if (!drag) return;
    const memberIndex = group.members.findIndex((m) => m.id === memberId);
    const vid = videos[memberIndex];
    const fps = vid?.fps ?? 30;
    let pxPerFrame = 1;
    if (e.shiftKey) pxPerFrame = 1 / 10;
    if (e.altKey) pxPerFrame = 1 / Math.max(1, Math.round(fps));
    const dx = e.clientX - drag.startX;
    const deltaFrames = Math.round(dx / pxPerFrame);
    const next = drag.baselineFrames + deltaFrames;
    drag.lastNext = next;
    setPendingOffsets((prev) =>
      prev[memberId] === next ? prev : { ...prev, [memberId]: next },
    );
  };

  const onPointerUp = (
    e: React.PointerEvent<HTMLDivElement>,
    memberId: string,
  ) => {
    const drag = dragRef.current[memberId];
    if (!drag) return;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    delete dragRef.current[memberId];
    setDraggingId(null);
    const member = group.members.find((m) => m.id === memberId);
    if (!member) {
      setPendingOffsets((prev) => {
        const next = { ...prev };
        delete next[memberId];
        return next;
      });
      return;
    }
    const finalOffset = drag.lastNext;
    if (finalOffset === member.offset_frames) {
      setPendingOffsets((prev) => {
        const next = { ...prev };
        delete next[memberId];
        return next;
      });
      return;
    }
    updateMember.mutate(
      { id: memberId, offset_frames: finalOffset },
      {
        onSettled: () => {
          setPendingOffsets((prev) => {
            const next = { ...prev };
            delete next[memberId];
            return next;
          });
        },
      },
    );
  };

  // 7+ tiles in one row become unreadable narrow slivers; wrap instead.
  const wrapAfter = group.members.length > 6;

  return (
    <div className="flex-1 min-h-0 bg-page p-1 flex flex-col">
      <div
        className={
          "flex-1 min-w-0 min-h-0 gap-1 " +
          (wrapAfter ? "grid grid-cols-3" : "flex flex-row")
        }
      >
        {group.members.map((m, i) => {
          const vid = videos[i];
          const isAnchor = i === safeAnchorIdx;
          const isFocused = focusedMemberId === m.id;
          const accent = vid ? hueForVideo(vid.id).border : "#4cc9f0";
          const visibleOffset = pendingOffsets[m.id] ?? m.offset_frames;
          const fps = vid?.fps ?? masterFps;
          const isDragging = draggingId === m.id;
          return (
            <div
              key={m.id}
              tabIndex={0}
              role="group"
              aria-label={`${vid?.original_filename ?? "camera"}${isAnchor ? " (anchor)" : ""}, offset ${visibleOffset} frames`}
              onFocus={() => onTileFocus(m.id)}
              onMouseDown={() => onTileFocus(m.id)}
              onPointerDown={(e) => onPointerDown(e, m.id, isAnchor)}
              onPointerMove={(e) => onPointerMove(e, m.id)}
              onPointerUp={(e) => onPointerUp(e, m.id)}
              onPointerCancel={(e) => onPointerUp(e, m.id)}
              className={
                "relative flex-1 min-w-0 min-h-0 bg-black rounded overflow-hidden outline-none " +
                "focus-visible:ring-2 focus-visible:ring-accent/60 " +
                (isAnchor
                  ? "border-2 cursor-default"
                  : isDragging
                    ? "border-2 cursor-grabbing"
                    : "border border-transparent cursor-grab hover:border-border") +
                (isFocused && !isAnchor ? " ring-1 ring-accent/40" : "")
              }
              style={{
                borderColor: isAnchor ? accent : isDragging ? accent : undefined,
              }}
              title={
                isAnchor
                  ? "Anchor — other cameras align to this one. Drag a different tile to nudge it."
                  : "Drag to nudge this camera · Shift = ×10 frames per px · Alt = ×fps"
              }
            >
              {vid && (
                <video
                  ref={(el) => {
                    videoRefs.current[i] = el;
                  }}
                  src={proxyUrl(group.incident_id, m.video_id)}
                  controls={false}
                  preload="auto"
                  muted={!isAnchor}
                  playsInline
                  className="absolute inset-0 w-full h-full bg-black object-contain pointer-events-none"
                />
              )}
              {/* Header overlay: pin · filename · offset */}
              <div className="absolute inset-x-0 top-0 h-7 px-2 flex items-center gap-2 bg-page/70 backdrop-blur-sm text-[11px] pointer-events-none">
                <button
                  type="button"
                  data-no-drag
                  onClick={(e) => {
                    e.stopPropagation();
                    setAnchorMemberId(m.id);
                  }}
                  className={
                    "pointer-events-auto p-1 -ml-1 rounded shrink-0 " +
                    (isAnchor
                      ? "text-accent"
                      : "text-ink-tertiary hover:text-ink-primary hover:bg-card/80")
                  }
                  title={
                    isAnchor
                      ? "This is the anchor. Click a different tile's pin to switch."
                      : "Pin as anchor — other cameras align to this one"
                  }
                  aria-label={isAnchor ? "Anchor" : "Pin as anchor"}
                  aria-pressed={isAnchor}
                >
                  <Pin size={13} fill={isAnchor ? "currentColor" : "none"} />
                </button>
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full shrink-0"
                  style={{ background: accent }}
                />
                <span
                  className="font-mono text-ink-primary truncate flex-1"
                  title={vid?.original_filename}
                >
                  {vid?.original_filename ?? m.video_id.slice(0, 8)}
                </span>
                {isAnchor ? (
                  <span className="px-1.5 py-0.5 rounded text-[9px] uppercase tracking-wider bg-accent/15 text-accent font-mono pointer-events-none">
                    anchor
                  </span>
                ) : (
                  <>
                    <span className="font-mono text-ink-secondary">
                      {visibleOffset}f
                    </span>
                    <span className="font-mono text-ink-tertiary">
                      {formatOffsetSeconds(visibleOffset, fps)}
                    </span>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
