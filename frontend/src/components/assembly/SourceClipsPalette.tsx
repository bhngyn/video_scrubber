/**
 * Left rail of the assembly editor. Lists each video in the incident; expand
 * to show its segment markers as draggable chips. Drag a chip onto the
 * assembly timeline to create a clip.
 *
 * Uses native HTML5 drag-and-drop. The drag payload is JSON:
 *   { kind: "marker", marker_id, label, source_in_frame, source_out_frame, video_id }
 *   { kind: "whole-video", video_id, frame_count }
 */
import { useState } from "react";
import { ChevronDown, ChevronRight, Film } from "lucide-react";
import { useQueries } from "@tanstack/react-query";

import { api } from "@/lib/api";
import type { MarkerRead, VideoRead } from "@/lib/types";
import { hueForVideo } from "./colors";

interface Props {
  videos: VideoRead[];
}

export type DragPayload =
  | {
      kind: "marker";
      marker_id: string;
      video_id: string;
      label: string;
      source_in_frame: number;
      source_out_frame: number;
      source_fps: number;
    }
  | {
      kind: "whole-video";
      video_id: string;
      frame_count: number;
      label: string;
      source_fps: number;
    };

export const DRAG_MIME = "application/x-video-explorer-clip";

export function SourceClipsPalette({ videos }: Props) {
  const markersQueries = useQueries({
    queries: videos.map((v) => ({
      queryKey: ["video", v.id, "markers"],
      queryFn: () => api.get<MarkerRead[]>(`/api/videos/${v.id}/markers`),
      staleTime: 5_000,
    })),
  });
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(videos.map((v) => [v.id, true]))
  );

  return (
    <div className="border-r border-border bg-panel flex flex-col">
      <div className="px-3 py-2 border-b border-border">
        <h3 className="text-xs uppercase tracking-wider text-ink-secondary">
          Source clips
        </h3>
      </div>
      <div className="overflow-y-auto flex-1">
        {videos.length === 0 && (
          <div className="text-xs text-ink-tertiary p-3">
            No videos in this incident.
          </div>
        )}
        {videos.map((v, i) => {
          const isOpen = expanded[v.id];
          const markers = (markersQueries[i]?.data ?? []) as MarkerRead[];
          const segments = markers.filter((m) => m.kind === "segment" && m.end_frame != null);
          const points = markers.filter((m) => m.kind === "point");
          const hue = hueForVideo(v.id);
          return (
            <div key={v.id} className="border-b border-border last:border-b-0">
              <button
                onClick={() =>
                  setExpanded((prev) => ({ ...prev, [v.id]: !prev[v.id] }))
                }
                className="w-full flex items-center gap-2 px-2 py-1.5 hover:bg-card text-left"
              >
                {isOpen ? (
                  <ChevronDown size={12} className="text-ink-tertiary" />
                ) : (
                  <ChevronRight size={12} className="text-ink-tertiary" />
                )}
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{ background: hue.border }}
                />
                <Film size={12} className="text-ink-tertiary" />
                <span className="font-mono text-xs text-ink-secondary truncate flex-1">
                  {v.original_filename}
                </span>
                <span className="text-[10px] text-ink-tertiary">
                  {segments.length} seg · {points.length} pt
                </span>
              </button>
              {isOpen && (
                <div className="pl-7 pr-2 pb-2 space-y-1">
                  {segments.length === 0 && (
                    <div className="text-[11px] text-ink-tertiary py-1">
                      No segments. Mark in/out in video review (I, O).
                    </div>
                  )}
                  {segments.map((m) => (
                    <SegmentChip key={m.id} marker={m} videoFps={v.fps ?? 30} />
                  ))}
                  {points.map((m) => (
                    <PointChip key={m.id} marker={m} />
                  ))}
                  <WholeVideoChip video={v} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SegmentChip({ marker, videoFps }: { marker: MarkerRead; videoFps: number }) {
  const onDragStart = (e: React.DragEvent) => {
    if (marker.end_frame == null) return;
    const payload: DragPayload = {
      kind: "marker",
      marker_id: marker.id,
      video_id: marker.video_id,
      label: marker.label,
      source_in_frame: marker.start_frame,
      source_out_frame: marker.end_frame,
      source_fps: videoFps,
    };
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
    // text/plain fallback: Safari historically filters custom MIME types out
    // of dataTransfer.types during dragover (only revealing them on drop),
    // and some external drop targets only see the standard types. The label
    // is harmless if dropped outside our app.
    e.dataTransfer.setData("text/plain", marker.label || "marker");
    e.dataTransfer.effectAllowed = "copy";
  };
  const dur = marker.end_frame != null ? marker.end_frame - marker.start_frame : 0;
  const durSec = videoFps > 0 ? (dur / videoFps).toFixed(1) : "?";
  return (
    <div
      draggable
      onDragStart={onDragStart}
      className="flex items-center gap-2 px-2 py-1 rounded border border-border bg-card cursor-grab active:cursor-grabbing hover:border-ink-tertiary"
      title="Drag onto a track to add to the assembly"
    >
      <span
        className="w-2 h-2 rounded-sm shrink-0"
        style={{ background: marker.color }}
      />
      <span className="text-xs text-ink-primary truncate flex-1">
        {marker.label || "(unlabeled)"}
      </span>
      <span className="text-[10px] font-mono text-ink-tertiary">
        {durSec}s
      </span>
    </div>
  );
}

function PointChip({ marker }: { marker: MarkerRead }) {
  return (
    <div
      className="flex items-center gap-2 px-2 py-1 rounded border border-dashed border-border bg-card opacity-50"
      title="Point markers can't be assembled — promote to a segment in video review"
    >
      <span
        className="w-2 h-2 rounded-sm shrink-0"
        style={{ background: marker.color }}
      />
      <span className="text-xs text-ink-secondary truncate flex-1">
        {marker.label || "(unlabeled point)"}
      </span>
      <span className="text-[10px] font-mono text-ink-tertiary">point</span>
    </div>
  );
}

function WholeVideoChip({ video }: { video: VideoRead }) {
  const onDragStart = (e: React.DragEvent) => {
    const payload: DragPayload = {
      kind: "whole-video",
      video_id: video.id,
      frame_count: video.frame_count ?? 0,
      label: video.original_filename,
      source_fps: video.fps ?? 30,
    };
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(payload));
    // See SegmentChip — Safari needs a standard type to pass through dragover.
    e.dataTransfer.setData("text/plain", video.original_filename);
    e.dataTransfer.effectAllowed = "copy";
  };
  if (!video.frame_count || video.frame_count <= 0) return null;
  return (
    <div
      draggable
      onDragStart={onDragStart}
      className="flex items-center gap-2 px-2 py-1 rounded border border-border bg-panel cursor-grab active:cursor-grabbing hover:border-ink-tertiary"
      title="Drag to add the entire video as one clip"
    >
      <Film size={10} className="text-ink-tertiary" />
      <span className="text-xs text-ink-secondary truncate flex-1">
        Add whole video
      </span>
    </div>
  );
}
