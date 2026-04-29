/**
 * Mouse / wheel input handlers for the timeline.
 *
 * Both renderers mount the same wrapper ``<div>`` and attach these handlers.
 * The handlers read marker positions and viewport state from the live refs
 * passed in, so they don't go stale on re-render.
 *
 * Behavior matches the original 2D-canvas implementation:
 *
 * - mouse-down inside the markers lane: hit-test, select+seek; or deselect.
 * - mouse-down elsewhere: scrub the playhead; drag-and-release pans it.
 * - wheel + ctrl/meta or vertical-dominant: zoom toward cursor frame.
 * - wheel horizontal: pan.
 */
import type React from "react";
import { useCallback } from "react";

import { useViewport, usePlayhead, pxToFrame } from "@/store/playhead";
import { useMarkerSelection } from "@/store/markers";
import type { MarkerRead } from "@/lib/types";

import { LANE_OFFSETS, LANE_MARKERS_H } from "./lanes";
import { pickMarkerAt } from "./hitTest";

export interface UseTimelineInputArgs {
  rootRef: React.RefObject<HTMLElement>;
  /** Live ref to the latest marker array; read at event time. */
  markersRef: React.MutableRefObject<MarkerRead[]>;
  /** Live ref to the latest frame count; read at event time. */
  frameCountRef: React.MutableRefObject<number | null>;
  /** Live ref to the latest layout width (CSS pixels). */
  widthRef: React.MutableRefObject<number>;
}

export interface TimelineInputHandlers {
  onMouseDown: (e: React.MouseEvent) => void;
  onWheel: (e: React.WheelEvent) => void;
}

export function useTimelineInput({
  rootRef,
  markersRef,
  frameCountRef,
  widthRef,
}: UseTimelineInputArgs): TimelineInputHandlers {
  const localX = useCallback(
    (ev: React.MouseEvent | MouseEvent | React.WheelEvent | WheelEvent) => {
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return 0;
      return Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
    },
    [rootRef],
  );

  const seekToPx = useCallback((px: number) => {
    const vp = useViewport.getState();
    const f = pxToFrame(px, vp);
    usePlayhead.getState().setFrame(f);
  }, []);

  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const x = localX(e);
      const y = e.nativeEvent.offsetY;

      // Hit-test the markers lane first.
      if (y >= LANE_OFFSETS.markers && y <= LANE_OFFSETS.markers + LANE_MARKERS_H) {
        const vp = useViewport.getState();
        const hit = pickMarkerAt(x, markersRef.current, vp);
        if (hit) {
          useMarkerSelection.getState().setSelected(hit.id);
          usePlayhead.getState().setFrame(hit.start_frame);
          return;
        }
        useMarkerSelection.getState().setSelected(null);
      }

      // Otherwise scrub the playhead.
      const setScrubbing = usePlayhead.getState().setScrubbing;
      setScrubbing(true);
      seekToPx(x);
      const move = (mv: MouseEvent) => seekToPx(localX(mv));
      const up = () => {
        setScrubbing(false);
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    },
    [localX, markersRef, seekToPx],
  );

  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      const frameCount = frameCountRef.current;
      if (!frameCount) return;
      e.preventDefault();
      const vp = useViewport.getState();
      const w = widthRef.current;

      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        const anchorPx = localX(e.nativeEvent);
        const anchorFrame = pxToFrame(anchorPx, vp);
        const factor = e.deltaY > 0 ? 1.15 : 1 / 1.15;
        useViewport.getState().zoomToward(anchorFrame, factor, w, frameCount);
      } else {
        const deltaFrames = e.deltaX * vp.framesPerPixel;
        useViewport.getState().setViewport({
          startFrame: Math.max(0, Math.floor(vp.startFrame + deltaFrames)),
        });
      }
    },
    [frameCountRef, widthRef, localX],
  );

  return { onMouseDown, onWheel };
}
