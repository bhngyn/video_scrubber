/**
 * `SpriteThumbnail` plus hover-scrub. Move the cursor across the tile and
 * the displayed frame follows the cursor's horizontal position; leave and
 * the thumb returns to its `defaultFrame`.
 *
 * Cheap because we're already loading the `thumbs_1s.jpg` sprite for the
 * static thumbnail — scrubbing just changes the `background-position` on
 * the same DOM node. No extra fetches, no extra decode.
 *
 * A thin progress bar at the bottom of the tile gives visual feedback so
 * the investigator knows where they are along the video's duration.
 */
import { useState } from "react";

import { SpriteThumbnail } from "@/components/SpriteThumbnail";
import { cn } from "@/lib/cn";

interface ScrubbableThumbnailProps {
  incidentId: string;
  videoId: string;
  fps: number;
  /** Frame to display when not hovering. */
  defaultFrame: number;
  /** Total source frames. Required so we can map cursor-x → frame. */
  frameCount: number;
  width?: number;
  tier?: "1s" | "5f";
  className?: string;
  /** Optional: a thumbnail wrapper class (e.g. accent ring on selected). */
  thumbClassName?: string;
}

export function ScrubbableThumbnail({
  incidentId,
  videoId,
  fps,
  defaultFrame,
  frameCount,
  width = 120,
  tier = "1s",
  className,
  thumbClassName,
}: ScrubbableThumbnailProps) {
  const [hoverFrame, setHoverFrame] = useState<number | null>(null);
  const safeFrameCount = Math.max(1, frameCount);

  const handleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const t = (e.clientX - rect.left) / rect.width;
    const clamped = Math.max(0, Math.min(0.9999, t));
    setHoverFrame(Math.floor(clamped * safeFrameCount));
  };

  const isScrubbing = hoverFrame != null;
  const shownFrame = hoverFrame ?? defaultFrame;
  const progress =
    isScrubbing && safeFrameCount > 0
      ? Math.min(1, shownFrame / safeFrameCount)
      : 0;

  return (
    <div
      className={cn("relative inline-block cursor-ew-resize", className)}
      onPointerEnter={handleMove}
      onPointerMove={handleMove}
      onPointerLeave={() => setHoverFrame(null)}
      aria-label="Scrub: move cursor across the thumbnail to preview the video"
    >
      <SpriteThumbnail
        incidentId={incidentId}
        videoId={videoId}
        fps={fps}
        frame={shownFrame}
        width={width}
        tier={tier}
        className={thumbClassName}
      />
      {isScrubbing && (
        <>
          {/* Progress fill */}
          <div
            className="absolute left-0 bottom-0 h-[3px] bg-accent pointer-events-none"
            style={{ width: `${progress * 100}%` }}
            aria-hidden
          />
          {/* Subtle full-width track */}
          <div
            className="absolute left-0 right-0 bottom-0 h-[3px] bg-page/40 pointer-events-none -z-10"
            aria-hidden
          />
        </>
      )}
    </div>
  );
}
