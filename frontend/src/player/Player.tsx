/**
 * Player: HTML5 ``<video>`` over the proxy + transport bar + keyboard.
 *
 * Frame stepping uses ``requestVideoFrameCallback`` so the on-screen frame
 * counter advances exactly with the rendered frame, not with the decoded-but-
 * not-yet-presented one. Speed control uses ``preservesPitch=true`` so audio
 * stays intelligible at 2× / 4×.
 */
import { useCallback, useEffect, useRef } from "react";
import {
  ChevronFirst,
  ChevronLast,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
} from "lucide-react";

import { Button } from "@/components/Button";
import { proxyUrl } from "@/timeline/assets";
import { usePlayhead } from "@/store/playhead";
import { formatFrameLabel, formatTimecode, timeToFrame } from "@/util/frames";

interface PlayerProps {
  incidentId: string;
  videoId: string;
  fps: number;
  duration: number | null;
  /**
   * Fires when the underlying ``<video>`` element raises ``error`` — e.g.
   * the proxy file is missing, truncated, or has a malformed bitstream that
   * the browser can't decode. Lets the host page surface a recovery affordance
   * instead of leaving the user staring at a black box.
   */
  onLoadError?: (err: MediaError | null) => void;
}

const SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 16] as const;

interface VideoFrameMeta {
  presentedFrames: number;
  mediaTime: number;
}
type VideoEl = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    cb: (now: number, metadata: VideoFrameMeta) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

export function Player({ incidentId, videoId, fps, duration, onLoadError }: PlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const speedRef = useRef<number>(1);
  // The frame rVFC most recently wrote into the playhead store. The follow-the-
  // playhead effect uses this to ignore frame changes that came from the video
  // itself — without it, the post-pause sub-frame drift kicks off a feedback
  // loop that scrubs the video backwards.
  const lastRvfcFrameRef = useRef<number>(-1);

  // Bind playhead store to the actual <video> element.
  const playhead = usePlayhead();

  // ---- requestVideoFrameCallback drives the playhead while video is playing.
  useEffect(() => {
    const v = videoRef.current as VideoEl | null;
    if (!v) return;
    let handle = 0;
    let cancelled = false;

    const tick = (_now: number, meta: VideoFrameMeta) => {
      if (cancelled) return;
      usePlayhead.getState().setSeconds(meta.mediaTime);
      lastRvfcFrameRef.current = usePlayhead.getState().frame;
      handle = v.requestVideoFrameCallback?.(tick) ?? 0;
    };
    handle = v.requestVideoFrameCallback?.(tick) ?? 0;
    return () => {
      cancelled = true;
      if (handle && v.cancelVideoFrameCallback) v.cancelVideoFrameCallback(handle);
    };
  }, [videoId]);

  // ---- Seek the <video> element when the playhead changes outside playback.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (playhead.playing) return;
    if (playhead.frame === lastRvfcFrameRef.current) return;
    const targetSec = playhead.seconds;
    if (Math.abs(v.currentTime - targetSec) > 1 / Math.max(1, fps) / 2) {
      v.currentTime = targetSec;
    }
  }, [playhead.frame, playhead.playing, fps]);

  // ---- Bind <video> events to the playing flag.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onPlay = () => usePlayhead.getState().setPlaying(true);
    const onPause = () => usePlayhead.getState().setPlaying(false);
    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("ended", onPause);
    return () => {
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("ended", onPause);
    };
  }, []);

  // ---- Keyboard transport (J/K/L, arrows, comma/period, Space).
  const playPause = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  }, []);

  // Anchor frame steps on whichever of (inferred-from-currentTime, store-frame)
  // is further ahead. Two FP traps to dodge:
  //   1. `playhead.frame` can trail `v.currentTime` by one frame at pause
  //      (rVFC fires on presented frames; pause can land between them) — so
  //      using only the store would swallow the first '.' press.
  //   2. After we set `v.currentTime = N / fps`, reading it back and
  //      re-quantizing can return `N-1` due to IEEE 754 round-trip — so using
  //      only the inferred frame would make repeat presses no-op.
  const stepFrames = useCallback(
    (n: number) => {
      const v = videoRef.current;
      if (!v) return;
      v.pause();
      const ph = usePlayhead.getState();
      const baseFrame = Math.max(timeToFrame(v.currentTime, ph.fps), ph.frame);
      ph.setFrame(baseFrame + n);
      v.currentTime = usePlayhead.getState().seconds;
    },
    []
  );

  const stepSeconds = useCallback(
    (n: number) => {
      const v = videoRef.current;
      if (!v) return;
      const ph = usePlayhead.getState();
      ph.setSeconds(v.currentTime + n);
      v.currentTime = usePlayhead.getState().seconds;
    },
    []
  );

  const setSpeed = useCallback((s: number) => {
    const v = videoRef.current;
    if (!v) return;
    speedRef.current = s;
    v.playbackRate = s;
    (v as HTMLVideoElement & { preservesPitch?: boolean }).preservesPitch = true;
  }, []);

  // J/K/L cycle through speed states.
  const transportJKL = useCallback((direction: "j" | "k" | "l") => {
    const v = videoRef.current;
    if (!v) return;
    if (direction === "k") {
      v.pause();
      setSpeed(1);
      return;
    }
    if (direction === "l") {
      // Forward, increase speed if already playing forward.
      if (v.paused || v.playbackRate < 0) {
        setSpeed(1);
      } else {
        const cur = v.playbackRate;
        const idx = SPEEDS.indexOf(cur as (typeof SPEEDS)[number]);
        const next = idx >= 0 ? SPEEDS[Math.min(SPEEDS.length - 1, idx + 1)] : 1;
        setSpeed(next);
      }
      void v.play();
      return;
    }
    // 'j' — reverse direction (or step back at 1× if reverse playback unsupported).
    // HTML5 reverse playback is unreliable in browsers; we fall back to stepping
    // backwards at fps Hz via setInterval. Keep it simple: pause + step -1.
    v.pause();
    stepFrames(-1);
  }, [setSpeed, stepFrames]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Don't hijack typing in inputs / contenteditable.
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      switch (e.key) {
        case " ":
          e.preventDefault();
          playPause();
          return;
        case ",":
          e.preventDefault();
          stepFrames(-1);
          return;
        case ".":
          e.preventDefault();
          stepFrames(1);
          return;
        case "ArrowLeft":
          e.preventDefault();
          stepSeconds(e.shiftKey ? -10 : -1);
          return;
        case "ArrowRight":
          e.preventDefault();
          stepSeconds(e.shiftKey ? 10 : 1);
          return;
        case "j":
        case "J":
          e.preventDefault();
          transportJKL("j");
          return;
        case "k":
        case "K":
          e.preventDefault();
          transportJKL("k");
          return;
        case "l":
        case "L":
          e.preventDefault();
          transportJKL("l");
          return;
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [playPause, stepFrames, stepSeconds, transportJKL]);

  return (
    <div className="flex flex-col">
      <div className="bg-black flex items-center justify-center" style={{ minHeight: 360 }}>
        <video
          ref={videoRef}
          src={proxyUrl(incidentId, videoId)}
          className="max-h-[60vh] max-w-full"
          controls={false}
          preload="auto"
          onError={() => {
            onLoadError?.(videoRef.current?.error ?? null);
          }}
          onLoadedData={() => {
            // Reset the error state once the file decodes — otherwise a
            // successful re-encode would leave the banner stuck on screen.
            onLoadError?.(null);
          }}
        />
      </div>

      <div className="h-12 px-3 bg-panel border-t border-border flex items-center gap-2">
        <Button size="sm" variant="ghost" title="Step −1 second" onClick={() => stepSeconds(-1)}>
          <ChevronFirst size={14} />
        </Button>
        <Button size="sm" variant="ghost" title="Frame back ( , )" onClick={() => stepFrames(-1)}>
          <ChevronLeft size={14} />
        </Button>
        <Button size="sm" variant="primary" title="Play / pause (Space)" onClick={playPause}>
          {playhead.playing ? <Pause size={14} /> : <Play size={14} />}
        </Button>
        <Button size="sm" variant="ghost" title="Frame forward ( . )" onClick={() => stepFrames(1)}>
          <ChevronRight size={14} />
        </Button>
        <Button size="sm" variant="ghost" title="Step +1 second" onClick={() => stepSeconds(1)}>
          <ChevronLast size={14} />
        </Button>

        <div className="ml-3 flex items-center gap-1 text-xs">
          <span className="text-ink-tertiary">Speed</span>
          <select
            value={speedRef.current}
            onChange={(e) => setSpeed(parseFloat(e.target.value))}
            className="bg-card border border-border rounded px-1 py-0.5 text-xs font-mono"
          >
            {SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
        </div>

        <div className="ml-auto text-sm font-mono">
          <span className="text-ink-primary">{formatTimecode(playhead.seconds)}</span>
          <span className="text-ink-tertiary mx-2">/</span>
          <span className="text-accent">{formatFrameLabel(playhead.frame)}</span>
          <span className="text-ink-tertiary text-xs ml-2">
            of {duration ? formatTimecode(duration) : "—"}
          </span>
        </div>
      </div>
    </div>
  );
}
