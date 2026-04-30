/**
 * Single horizontal row of live <video> tiles, one per sync member, all driven
 * by the shared playhead with their per-member offset_frames. Replaces the old
 * sprite-thumb compare strip + 2x2 playback grid: one surface, real video, full
 * available height.
 *
 * The "primary" tile is unmuted and drives the master playhead via timeupdate;
 * the rest seek to the playhead each RAF tick. Click "make primary" on any
 * tile to swap.
 */
import { useEffect } from "react";

import { hueForVideo } from "@/components/assembly/colors";
import type { SyncGroupRead, VideoRead } from "@/lib/types";
import { usePlayhead } from "@/store/playhead";
import { proxyUrl } from "@/timeline/assets";

interface Props {
  group: SyncGroupRead;
  videos: VideoRead[];
  primaryIdx: number;
  setPrimaryIdx: (i: number) => void;
  videoRefs: React.MutableRefObject<(HTMLVideoElement | null)[]>;
}

export function LivePreviewRow({
  group,
  videos,
  primaryIdx,
  setPrimaryIdx,
  videoRefs,
}: Props) {
  const masterFps = videos[primaryIdx]?.fps ?? 30;

  // Drive secondary videos from the playhead.
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const ph = usePlayhead.getState();
      group.members.forEach((m, i) => {
        const v = videoRefs.current[i];
        if (!v) return;
        const vid = videos[i];
        if (!vid) return;
        if (i === primaryIdx) return;
        const fps = vid.fps ?? masterFps;
        const targetSec = ph.seconds - m.offset_frames / fps;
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
  }, [group, videos, primaryIdx, masterFps, videoRefs]);

  // Bind primary <video> events so it drives the master playhead.
  useEffect(() => {
    const v = videoRefs.current[primaryIdx];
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
  }, [primaryIdx, videos.length, videoRefs]);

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
          const isPrimary = i === primaryIdx;
          const accent = vid ? hueForVideo(vid.id).border : "#4cc9f0";
          return (
            <div
              key={m.id}
              className={
                "relative flex-1 min-w-0 min-h-0 bg-black rounded overflow-hidden " +
                (isPrimary ? "border-2" : "border border-transparent")
              }
              style={{ borderColor: isPrimary ? accent : undefined }}
            >
              {vid && (
                <video
                  ref={(el) => {
                    videoRefs.current[i] = el;
                  }}
                  src={proxyUrl(group.incident_id, m.video_id)}
                  controls={false}
                  preload="auto"
                  muted={!isPrimary}
                  playsInline
                  className="absolute inset-0 w-full h-full bg-black object-contain"
                />
              )}
              {/* Header overlay: filename + offset + make-primary */}
              <div className="absolute inset-x-0 top-0 h-6 px-2 flex items-center gap-2 bg-page/70 backdrop-blur-sm text-[11px] pointer-events-none">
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
                <span className="font-mono text-ink-tertiary">
                  {m.offset_frames}f
                </span>
                <button
                  type="button"
                  onClick={() => setPrimaryIdx(i)}
                  className={
                    "pointer-events-auto px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wider " +
                    (isPrimary
                      ? "bg-accent text-page"
                      : "bg-card/80 border border-border text-ink-secondary hover:text-ink-primary")
                  }
                  title={
                    isPrimary
                      ? "This video drives the master playhead"
                      : "Make this video drive the master playhead"
                  }
                >
                  {isPrimary ? "primary" : "make primary"}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
