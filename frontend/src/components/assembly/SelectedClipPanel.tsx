/**
 * Right rail of the assembly editor. Per the user's "no double UI" rule,
 * source_in / source_out are NOT editable here — they live with the segment
 * marker (or the clip's trim handles on the timeline). This panel focuses on
 * assembly-level metadata: label, master position, track index. It also
 * mounts a small inline preview that plays the proxy from in to out so you
 * can verify the cut without leaving the page.
 */
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ChevronRight,
  ExternalLink,
  Pause,
  Play,
  Trash2,
} from "lucide-react";

import { Button } from "@/components/Button";
import { Field, TextInput } from "@/components/Field";
import {
  useAddAssemblySegment,
  useDeleteAssemblySegment,
  useUpdateAssemblySegment,
} from "@/lib/queries";
import { proxyUrl } from "@/timeline/assets";
import type { AssemblyRead, AssemblySegmentRead, VideoRead } from "@/lib/types";

interface Props {
  assembly: AssemblyRead;
  segment: AssemblySegmentRead;
  video: VideoRead | undefined;
  onClose: () => void;
}

export function SelectedClipPanel({ assembly, segment, video, onClose }: Props) {
  const update = useUpdateAssemblySegment(assembly.id);
  const del = useDeleteAssemblySegment(assembly.id);
  const dup = useAddAssemblySegment(assembly.id);
  const navigate = useNavigate();

  const fps = assembly.frame_rate || 30;
  const sourceFps = video?.fps ?? fps;

  const [label, setLabel] = useState(segment.label);
  useEffect(() => setLabel(segment.label), [segment.id, segment.label]);

  const dur = segment.source_out_frame - segment.source_in_frame;
  const masterSeconds = segment.sequence_start_frame / Math.max(1, fps);

  const patch = (p: Partial<AssemblySegmentRead>) => {
    update.mutate(
      {
        id: segment.id,
        patch: {
          track_index: p.track_index,
          sequence_start_frame: p.sequence_start_frame,
          label: p.label,
        },
      },
      {
        onError: (err: unknown) => {
          window.alert(
            err instanceof Error ? err.message : "Failed to update clip."
          );
        },
      }
    );
  };

  const onConfirmDelete = () => {
    if (
      !window.confirm(
        "Remove this clip from the assembly? The source video and its segment marker are unchanged."
      )
    )
      return;
    del.mutate(segment.id, { onSuccess: onClose });
  };

  const onDuplicate = () => {
    const newStart = segment.sequence_start_frame + dur + 1;
    dup.mutate({
      video_id: segment.video_id,
      source_in_frame: segment.source_in_frame,
      source_out_frame: segment.source_out_frame,
      track_index: segment.track_index,
      sequence_start_frame: newStart,
      label: segment.label,
    });
  };

  const onReveal = () => {
    const seekFrame = Math.max(0, Math.floor(segment.source_in_frame));
    navigate(
      `/incidents/${assembly.incident_id}/videos/${segment.video_id}?seek=${seekFrame}`
    );
  };

  return (
    <aside className="w-[320px] border-l border-border bg-panel flex flex-col">
      <div className="px-3 py-2 border-b border-border flex items-center gap-2">
        <h3 className="text-xs uppercase tracking-wider text-ink-secondary flex-1">
          Selected clip
        </h3>
        <Button size="sm" variant="ghost" onClick={onClose} title="Close">
          <ChevronRight size={12} />
        </Button>
      </div>

      <div className="overflow-y-auto flex-1">
        {/* Inline preview player */}
        <div className="border-b border-border">
          <ClipPreview
            incidentId={assembly.incident_id}
            videoId={segment.video_id}
            sourceInFrame={segment.source_in_frame}
            sourceOutFrame={segment.source_out_frame}
            sourceFps={sourceFps}
          />
        </div>

        <div className="px-3 py-3 space-y-3">
          <div className="text-xs text-ink-tertiary font-mono truncate" title={video?.original_filename}>
            {video?.original_filename ?? segment.video_id.slice(0, 8)}
          </div>

          <Field label="Label" hint="Shown on the clip in the timeline.">
            <TextInput
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              onBlur={() => {
                if (label !== segment.label) patch({ label });
              }}
              placeholder="(optional)"
            />
          </Field>

          <Field label="Master position" hint={`${masterSeconds.toFixed(2)}s`}>
            <TextInput
              value={String(segment.sequence_start_frame)}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(n) && n >= 0) {
                  patch({ sequence_start_frame: n });
                }
              }}
              className="font-mono"
            />
          </Field>

          <Field label="Track">
            <select
              value={segment.track_index}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(n)) patch({ track_index: n });
              }}
              className="w-full bg-panel border border-border rounded px-2.5 py-1.5 text-sm text-ink-primary focus:outline-none focus:border-accent-dim transition-colors"
            >
              {Array.from(
                new Set([0, 1, 2, segment.track_index, segment.track_index + 1])
              )
                .sort((a, b) => a - b)
                .map((idx) => (
                  <option key={idx} value={idx}>
                    V{idx}
                  </option>
                ))}
            </select>
          </Field>

          {/* Read-only cut info — editing this happens in video review by
              editing the underlying segment marker. */}
          <div className="border border-border rounded bg-card px-2.5 py-2 text-xs space-y-1">
            <div className="text-ink-tertiary uppercase tracking-wider text-[10px] mb-1">
              Cut
            </div>
            <div>
              In{" "}
              <span className="font-mono text-ink-primary">
                {segment.source_in_frame}
              </span>
              <span className="text-ink-tertiary">
                {sourceFps > 0
                  ? `  ·  ${(segment.source_in_frame / sourceFps).toFixed(2)}s`
                  : ""}
              </span>
            </div>
            <div>
              Out{" "}
              <span className="font-mono text-ink-primary">
                {segment.source_out_frame}
              </span>
              <span className="text-ink-tertiary">
                {sourceFps > 0
                  ? `  ·  ${(segment.source_out_frame / sourceFps).toFixed(2)}s`
                  : ""}
              </span>
            </div>
            <div>
              Duration{" "}
              <span className="font-mono text-ink-primary">
                {dur} frames
                {sourceFps > 0 ? `  ·  ${(dur / sourceFps).toFixed(2)}s` : ""}
              </span>
            </div>
            <div className="text-ink-tertiary pt-1">
              To change the cut, drag the clip's edges on the timeline, or open
              the source and edit the segment marker.
            </div>
          </div>
        </div>
      </div>

      <div className="px-3 py-2 border-t border-border flex items-center gap-1.5">
        <Button size="sm" variant="secondary" onClick={onReveal}>
          <ExternalLink size={12} /> Reveal in source
        </Button>
        <Button size="sm" variant="ghost" onClick={onDuplicate} disabled={dup.isPending}>
          Duplicate
        </Button>
        <Button
          size="sm"
          variant="danger"
          onClick={onConfirmDelete}
          disabled={del.isPending}
          className="ml-auto"
        >
          <Trash2 size={12} />
        </Button>
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------------------
// Inline preview player. Plays the proxy clipped to [in, out].
// ---------------------------------------------------------------------------

function ClipPreview({
  incidentId,
  videoId,
  sourceInFrame,
  sourceOutFrame,
  sourceFps,
}: {
  incidentId: string;
  videoId: string;
  sourceInFrame: number;
  sourceOutFrame: number;
  sourceFps: number;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);

  const inSec = sourceInFrame / Math.max(1, sourceFps);
  const outSec = sourceOutFrame / Math.max(1, sourceFps);

  // Whenever the clip changes (different segment selected, or trim changed),
  // seek back to the start of the in-point.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const seek = () => {
      try {
        v.currentTime = inSec;
      } catch {
        // not yet loaded
      }
    };
    if (Number.isFinite(v.duration)) seek();
    else {
      const h = () => {
        seek();
        v.removeEventListener("loadedmetadata", h);
      };
      v.addEventListener("loadedmetadata", h);
      return () => v.removeEventListener("loadedmetadata", h);
    }
    setPlaying(false);
    v.pause();
  }, [videoId, inSec, outSec]);

  // Stop at the out-point.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onTime = () => {
      if (v.currentTime >= outSec) {
        v.pause();
        v.currentTime = inSec;
        setPlaying(false);
      }
    };
    v.addEventListener("timeupdate", onTime);
    return () => v.removeEventListener("timeupdate", onTime);
  }, [inSec, outSec]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      if (v.currentTime < inSec || v.currentTime >= outSec) {
        v.currentTime = inSec;
      }
      void v.play();
      setPlaying(true);
    } else {
      v.pause();
      setPlaying(false);
    }
  };

  return (
    <div className="bg-page">
      <video
        ref={videoRef}
        src={proxyUrl(incidentId, videoId)}
        muted
        playsInline
        controls={false}
        preload="metadata"
        className="w-full aspect-video bg-black object-contain"
      />
      <div className="px-2 py-1 flex items-center gap-2 text-[11px] bg-card border-t border-border">
        <Button size="sm" variant="ghost" onClick={togglePlay} title="Play / pause within cut">
          {playing ? <Pause size={11} /> : <Play size={11} />}
        </Button>
        <span className="font-mono text-ink-secondary">
          {fmtSec(inSec)} → {fmtSec(outSec)}
        </span>
        <span className="ml-auto text-ink-tertiary">muted preview</span>
      </div>
    </div>
  );
}

function fmtSec(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.floor((s - Math.floor(s)) * 100);
  return `${m}:${String(sec).padStart(2, "0")}.${String(ms).padStart(2, "0")}`;
}
