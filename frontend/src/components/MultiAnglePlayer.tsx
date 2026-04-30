/**
 * Transient overlay player: up to four phash-aligned angles share a single
 * playhead. Implemented purely client-side using each video's proxy.mp4 and
 * the per-witness offsets the moment cluster already gave us.
 *
 * Sync model. All angles play simultaneously — the browser handles native
 * frame presentation per element. One angle is the "leader" (by default the
 * first witness in the moment); its `requestVideoFrameCallback` drives a
 * master frame counter. On every leader frame we check each follower's
 * `currentTime` against where it *should* be and re-seek only when the drift
 * exceeds `SYNC_TOLERANCE_FRAMES`, which keeps small natural drifts from
 * causing a `currentTime` write every frame (visible jitter).
 *
 * Each witness has a `start_frame` in *its own* coordinate system; the
 * moment's representative time is "leader's start_frame at master frame 0",
 * so a follower at master frame F should be at:
 *
 *   followerFrame = follower.start_frame + (F - leader.start_frame)
 *
 * (Both expressed in their respective fps — the proxy preserves source fps.)
 *
 * Only the leader carries audio (followers `muted`); Esc dismisses; nothing
 * is persisted.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Pause, Play, X } from "lucide-react";

import type { Moment } from "@/lib/moments";
import { useIncidentVideos } from "@/lib/queries";
import { proxyUrl } from "@/timeline/assets";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";
import { Button } from "./Button";

const SYNC_TOLERANCE_FRAMES = 3;
const MAX_ANGLES = 4;

interface MultiAnglePlayerProps {
  open: boolean;
  onClose: () => void;
  incidentId: string;
  moment: Moment | null;
}

interface Angle {
  videoId: string;
  filename: string;
  fps: number;
  startFrameInSource: number;
}

export function MultiAnglePlayer({
  open,
  onClose,
  incidentId,
  moment,
}: MultiAnglePlayerProps) {
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const [playing, setPlaying] = useState(false);
  const [masterFrame, setMasterFrame] = useState(0);
  const masterFrameRef = useRef(0);
  const videoRefs = useRef<Array<HTMLVideoElement | null>>([]);
  const rvfcHandleRef = useRef<number | null>(null);

  const angles = useMemo<Angle[]>(() => {
    if (!moment) return [];
    const byId = new Map(videos.map((v) => [v.id, v]));
    return moment.witnesses.slice(0, MAX_ANGLES).map((w) => {
      const v = byId.get(w.video_id);
      return {
        videoId: w.video_id,
        filename: v?.original_filename ?? "video",
        fps: v?.fps ?? 30,
        startFrameInSource: w.start_frame,
      };
    });
  }, [moment, videos]);

  const leaderFps = angles[0]?.fps ?? 30;
  const leaderStartFrame = angles[0]?.startFrameInSource ?? 0;

  // Slider window: ±10 s around the moment, plus the moment band width itself.
  // Lets the investigator scrub the seconds before/after to confirm a match
  // without leaving the overlay. Recomputed only on moment / leader change.
  const leaderWitness = moment?.witnesses[0];
  const bandFrames =
    leaderWitness && leaderWitness.end_frame > leaderWitness.start_frame
      ? leaderWitness.end_frame - leaderWitness.start_frame
      : 0;
  const windowFrames = Math.round(10 * leaderFps);
  const sliderMin = -windowFrames;
  const sliderMax = windowFrames + bandFrames;
  const clampMaster = (f: number) =>
    Math.max(sliderMin, Math.min(sliderMax, f));

  // Reset frame and pause whenever the moment changes.
  useEffect(() => {
    masterFrameRef.current = 0;
    setMasterFrame(0);
    setPlaying(false);
    // Seek every video to its corresponding starting frame.
    angles.forEach((a, i) => {
      const v = videoRefs.current[i];
      if (v) v.currentTime = a.startFrameInSource / a.fps;
    });
  }, [moment?.id, angles.length]);

  // Esc to dismiss is handled by Radix Dialog. We add the spacebar play/pause
  // shortcut and arrow-key frame stepping when the dialog is open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        const stepFrames = e.shiftKey ? 10 : 1;
        seekTo(clampMaster(masterFrameRef.current + stepFrames));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        const stepFrames = e.shiftKey ? 10 : 1;
        seekTo(clampMaster(masterFrameRef.current - stepFrames));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Drive the leader's playback; on every leader frame, push followers.
  useEffect(() => {
    if (!open || angles.length === 0) return;
    const leaderEl = videoRefs.current[0];
    if (!leaderEl) return;

    let cancelled = false;
    const onLeaderFrame = (
      _now: DOMHighResTimeStamp,
      meta: VideoFrameCallbackMetadata
    ) => {
      if (cancelled) return;
      // mediaTime is in seconds against the proxy's timeline.
      const leaderFrameNow = Math.round(meta.mediaTime * leaderFps);
      const masterNow = leaderFrameNow - leaderStartFrame;
      if (masterNow !== masterFrameRef.current) {
        masterFrameRef.current = masterNow;
        setMasterFrame(masterNow);
        // Push followers.
        for (let i = 1; i < angles.length; i++) {
          const v = videoRefs.current[i];
          const a = angles[i];
          if (!v || !a) continue;
          const desiredFrame = a.startFrameInSource + masterNow;
          const desiredSeconds = desiredFrame / a.fps;
          const actualFrame = Math.round(v.currentTime * a.fps);
          if (Math.abs(desiredFrame - actualFrame) > SYNC_TOLERANCE_FRAMES) {
            v.currentTime = desiredSeconds;
          }
        }
      }
      const handle = leaderEl.requestVideoFrameCallback(onLeaderFrame);
      rvfcHandleRef.current = handle;
    };
    const handle = leaderEl.requestVideoFrameCallback(onLeaderFrame);
    rvfcHandleRef.current = handle;
    return () => {
      cancelled = true;
      if (rvfcHandleRef.current != null) {
        leaderEl.cancelVideoFrameCallback(rvfcHandleRef.current);
        rvfcHandleRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, angles.length, leaderFps, leaderStartFrame]);

  // Drive play/pause into every angle. All videos play natively; the rVFC loop
  // above corrects any drift between them. (Setting `currentTime` on a paused
  // <video> doesn't reliably present frames at native rate, which is why we
  // can't keep followers paused and seek-driven.)
  useEffect(() => {
    if (playing) {
      const leaderEl = videoRefs.current[0];
      if (!leaderEl) return;
      void leaderEl.play().catch(() => setPlaying(false));
      for (let i = 1; i < angles.length; i++) {
        const v = videoRefs.current[i];
        if (!v) continue;
        void v.play().catch((err) => {
          console.warn("MultiAnglePlayer: follower play() rejected", err);
        });
      }
    } else {
      for (let i = 0; i < angles.length; i++) {
        videoRefs.current[i]?.pause();
      }
    }
  }, [playing, angles.length]);

  const seekTo = (masterFrameTarget: number) => {
    masterFrameRef.current = masterFrameTarget;
    setMasterFrame(masterFrameTarget);
    angles.forEach((a, i) => {
      const v = videoRefs.current[i];
      if (!v) return;
      v.currentTime = (a.startFrameInSource + masterFrameTarget) / a.fps;
    });
  };

  if (!moment) return null;

  // Layout: 1 angle = full size, 2 = side by side, 3-4 = 2x2.
  const gridClass =
    angles.length <= 1
      ? "grid-cols-1 grid-rows-1"
      : angles.length === 2
      ? "grid-cols-2 grid-rows-1"
      : "grid-cols-2 grid-rows-2";

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm transition-opacity" />
        <Dialog.Content
          className={cn(
            "fixed inset-4 z-50 rounded-lg border border-border bg-page",
            "flex flex-col focus:outline-none",
          )}
        >
          <Dialog.Title className="sr-only">Multi-angle preview</Dialog.Title>
          <Dialog.Description className="sr-only">
            {angles.length} synchronized angles of one matching scene.
          </Dialog.Description>
          <header className="flex items-center justify-between px-4 h-11 border-b border-border">
            <div className="flex items-baseline gap-2">
              <span className="text-prose-base font-medium text-ink-primary">
                Multi-angle preview
              </span>
              <span className="text-prose-xs text-ink-tertiary">
                {angles.length} {angles.length === 1 ? "angle" : "angles"} ·
                mean similarity {moment.mean_similarity.toFixed(2)}
              </span>
            </div>
            <Dialog.Close
              className="text-ink-tertiary hover:text-ink-primary p-1 -m-1"
              aria-label="Close"
            >
              <X size={18} />
            </Dialog.Close>
          </header>
          <div className={cn("grid gap-px bg-border flex-1 min-h-0", gridClass)}>
            {angles.map((a, i) => (
              <div
                key={a.videoId}
                className="relative bg-page min-h-0 min-w-0 overflow-hidden"
              >
                <video
                  ref={(el) => (videoRefs.current[i] = el)}
                  src={proxyUrl(incidentId, a.videoId)}
                  muted={i !== 0}
                  playsInline
                  preload="auto"
                  className="w-full h-full object-contain"
                />
                <div className="absolute top-2 left-2 inline-flex items-center gap-2 px-2 py-1 rounded bg-page/85 text-prose-xs font-tabular">
                  <span className="text-ink-primary truncate max-w-[18rem]">
                    {a.filename}
                  </span>
                  <span className="text-ink-tertiary">
                    f{a.startFrameInSource + masterFrame}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <footer className="border-t border-border px-4 h-12 flex items-center gap-3">
            <Button
              variant="primary"
              size="sm"
              onClick={() => setPlaying((p) => !p)}
              shortcut="Space"
              tip={playing ? "Pause" : "Play"}
              aria-label={playing ? "Pause" : "Play"}
            >
              {playing ? <Pause size={14} /> : <Play size={14} />}
            </Button>
            <span className="text-prose-xs text-ink-tertiary font-tabular tracking-wider shrink-0">
              {formatTimecode(masterFrame / leaderFps)}
            </span>
            <input
              type="range"
              min={sliderMin}
              max={sliderMax}
              step={1}
              value={clampMaster(masterFrame)}
              onPointerDown={() => setPlaying(false)}
              onChange={(e) => seekTo(Number(e.target.value))}
              className="flex-1 accent-accent-primary"
              aria-label="Scrub multi-angle preview"
            />
            <span className="text-prose-xs text-ink-tertiary shrink-0">
              ←/→ frame · Shift+←/→ ten frames
            </span>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
