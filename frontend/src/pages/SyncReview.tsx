/**
 * Sync mode (v3) — formerly the SyncReview page.
 *
 * Compact layout: a single live-video preview row fills the upper half of the
 * viewport (one tile per source, all driven by the shared playhead with their
 * per-member offset_frames). The multi-lane sync timeline sits below for
 * alignment editing (drag, snap, marker click, ←/→ nudge, anchor pin).
 *
 * **Anchor** is the merged concept that used to be split between "primary"
 * (which video drives playback/audio) and "reference" (which lane's offset
 * is the master-time origin). Both surfaces (tile row + lane timeline) now
 * read/write the same `anchorMemberId` lifted to this page.
 *
 * Chrome (header / mode strip / threshold chip / multi-angle dock) is
 * provided by WorkspaceLayout — this component owns only the body.
 */
import { useMemo, useRef, useState, useEffect } from "react";
import { useNavigate, useOutletContext, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Pause, Play, Crosshair, Undo2 } from "lucide-react";

import { Button } from "@/components/Button";
import { HeaderPicker } from "@/components/HeaderPicker";
import { LivePreviewRow } from "@/components/sync/LivePreviewRow";
import { MultiLaneSyncTimeline } from "@/components/sync/MultiLaneSyncTimeline";
import { computeBatchSyncAtMoment } from "@/components/sync/syncMath";
import { api } from "@/lib/api";
import {
  useBatchUpdateSyncMembers,
  useSyncGroup,
  useSyncGroups,
} from "@/lib/queries";
import type { VideoRead } from "@/lib/types";
import { usePlayhead } from "@/store/playhead";
import { useWorkspace } from "@/store/workspace";
import { formatFrameLabel, formatTimecode } from "@/util/frames";
import type { WorkspaceContext } from "@/components/workspace/WorkspaceLayout";

interface UndoSnapshot {
  // Snapshot of every member's offset_frames *before* "Sync at this moment"
  // ran, so the toast can restore them in one click.
  offsets: { id: string; offset_frames: number }[];
  capturedAt: number;
}

export default function SyncMode() {
  const { incident } = useOutletContext<WorkspaceContext>();
  const incidentId = incident.id;
  const { sgId = "" } = useParams<{ sgId: string }>();
  const navigate = useNavigate();
  const { data: group } = useSyncGroup(sgId);
  const { data: allGroups = [] } = useSyncGroups(incidentId);

  const rememberSyncGroup = useWorkspace((s) => s.rememberSyncGroup);
  useEffect(() => {
    if (sgId) rememberSyncGroup(incidentId, sgId);
  }, [incidentId, sgId, rememberSyncGroup]);

  const memberVideos = useQuery({
    queryKey: ["sync", sgId, "videos"],
    enabled: Boolean(group),
    queryFn: async () => {
      if (!group) return [];
      return Promise.all(
        group.members.map((m) => api.get<VideoRead>(`/api/videos/${m.video_id}`)),
      );
    },
  });
  const videos: VideoRead[] = memberVideos.data ?? [];

  // ----- Lifted state shared between LivePreviewRow and MultiLaneSyncTimeline -----
  const [anchorMemberId, setAnchorMemberId] = useState<string | null>(null);
  const [pendingOffsets, setPendingOffsets] = useState<Record<string, number>>(
    {},
  );
  const [focusedMemberId, setFocusedMemberId] = useState<string | null>(null);
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);

  // Initialize / repair anchor when the group's members change.
  useEffect(() => {
    if (!group) return;
    if (
      !anchorMemberId ||
      !group.members.some((m) => m.id === anchorMemberId)
    ) {
      setAnchorMemberId(group.members[0]?.id ?? null);
    }
  }, [group, anchorMemberId]);

  const anchorIdx = useMemo(() => {
    if (!group) return 0;
    const i = group.members.findIndex((m) => m.id === anchorMemberId);
    return i >= 0 ? i : 0;
  }, [group, anchorMemberId]);

  const masterFps = videos[anchorIdx]?.fps ?? 30;
  const masterFrameCount = videos[anchorIdx]?.frame_count ?? null;

  useEffect(() => {
    if (!videos[anchorIdx]) return;
    usePlayhead.getState().setVideoMetadata({
      fps: masterFps,
      frameCount: masterFrameCount,
    });
  }, [anchorIdx, masterFps, masterFrameCount]);

  const playhead = usePlayhead();
  const playPause = () => {
    if (!group) return;
    const anchor = videoRefs.current[anchorIdx];
    if (!anchor) return;
    const willPlay = anchor.paused;
    // Resync each secondary to its target time before commanding play/pause
    // so the user sees instant, in-sync action.
    group.members.forEach((m, i) => {
      const v = videoRefs.current[i];
      if (!v) return;
      if (i !== anchorIdx) {
        const fps = videos[i]?.fps ?? masterFps;
        const offset = pendingOffsets[m.id] ?? m.offset_frames;
        const targetSec = anchor.currentTime - offset / fps;
        v.currentTime = Math.max(0, targetSec);
      }
      if (willPlay) void v.play().catch(() => {});
      else v.pause();
    });
  };

  // ------------- Sync at this moment -------------
  const batchUpdate = useBatchUpdateSyncMembers(group?.id ?? "");
  const [undoSnapshot, setUndoSnapshot] = useState<UndoSnapshot | null>(null);
  const [syncFlash, setSyncFlash] = useState<string | null>(null);

  const syncAtMoment = () => {
    if (!group) return;
    const anchorMember = group.members[anchorIdx];
    if (!anchorMember) return;
    const anchorVideo = videos[anchorIdx];
    const anchorFps = anchorVideo?.fps ?? 30;
    const anchorElement = videoRefs.current[anchorIdx];
    if (!anchorElement) return;
    const anchorDisplayedFrame = Math.round(
      anchorElement.currentTime * anchorFps,
    );
    const others = group.members
      .map((m, i) => {
        if (i === anchorIdx) return null;
        const vid = videos[i];
        const vEl = videoRefs.current[i];
        if (!vid || !vEl) return null;
        const fps = vid.fps ?? 30;
        return {
          memberId: m.id,
          fps,
          displayedFrame: Math.round(vEl.currentTime * fps),
        };
      })
      .filter((x): x is { memberId: string; fps: number; displayedFrame: number } =>
        x !== null,
      );
    if (others.length === 0) return;
    const newOffsets = computeBatchSyncAtMoment({
      anchor: {
        memberId: anchorMember.id,
        fps: anchorFps,
        displayedFrame: anchorDisplayedFrame,
        offsetFrames: anchorMember.offset_frames,
      },
      others,
    });
    // Snapshot prior offsets so we can offer Undo.
    const snapshot: UndoSnapshot = {
      offsets: group.members.map((m) => ({
        id: m.id,
        offset_frames: m.offset_frames,
      })),
      capturedAt: Date.now(),
    };
    const updates = Object.entries(newOffsets).map(([id, offset_frames]) => ({
      id,
      offset_frames,
    }));
    if (updates.length === 0) return;
    batchUpdate.mutate(updates, {
      onSuccess: () => {
        setUndoSnapshot(snapshot);
        setSyncFlash(`Synced ${updates.length} cameras at ${formatTimecode(playhead.seconds)} / ${formatFrameLabel(anchorDisplayedFrame)}`);
        // Auto-dismiss after 8 s
        window.setTimeout(() => setSyncFlash(null), 8000);
      },
    });
  };

  const undoSync = () => {
    if (!undoSnapshot) return;
    batchUpdate.mutate(
      undoSnapshot.offsets.map((o) => ({
        id: o.id,
        offset_frames: o.offset_frames,
      })),
      {
        onSuccess: () => {
          setUndoSnapshot(null);
          setSyncFlash(null);
        },
      },
    );
  };

  if (!group) {
    return (
      <div className="max-w-7xl mx-auto px-6 py-8 text-sm text-ink-tertiary">
        Loading…
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Compact toolbar: group name + transport + TC + Sync-at-moment + hint */}
      <div className="h-9 shrink-0 border-b border-border bg-panel px-3 flex items-center gap-3 text-sm">
        <HeaderPicker
          current={{
            id: group.id,
            label: group.name || "Untitled sync group",
            sublabel: `${group.members.length} videos`,
          }}
          items={allGroups.map((g) => ({
            id: g.id,
            label: g.name || "Untitled sync group",
            sublabel: `${g.members.length} videos`,
          }))}
          onPick={(id) => navigate(`/incidents/${incidentId}/sync-groups/${id}`)}
        />
        <Button size="sm" variant="primary" onClick={playPause} className="ml-2">
          {playhead.playing ? <Pause size={14} /> : <Play size={14} />}
        </Button>
        <div className="text-xs font-mono shrink-0">
          <span className="text-ink-primary">{formatTimecode(playhead.seconds)}</span>
          <span className="text-ink-tertiary mx-1.5">/</span>
          <span className="text-accent">{formatFrameLabel(playhead.frame)}</span>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={syncAtMoment}
          disabled={group.members.length < 2 || batchUpdate.isPending}
          className="ml-1"
          title="Recompute every camera's offset so the frame each tile is currently displaying lines up with the anchor's frame. Use after scrubbing each tile to a shared visual moment."
        >
          <Crosshair size={13} className="mr-1" />
          Sync at moment
        </Button>
        {syncFlash && (
          <div className="ml-2 flex items-center gap-1.5 text-[11px] text-accent">
            <span className="truncate max-w-[280px]">{syncFlash}</span>
            {undoSnapshot && (
              <button
                type="button"
                onClick={undoSync}
                disabled={batchUpdate.isPending}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-accent/40 text-accent hover:bg-accent/10 disabled:opacity-50"
                title="Restore offsets from before Sync at moment"
              >
                <Undo2 size={11} />
                Undo
              </button>
            )}
          </div>
        )}
        <span
          className="ml-auto text-[11px] text-ink-tertiary truncate"
          title="Top tiles: drag to nudge that camera; click pin to anchor. Bottom lanes: drag to nudge; ←/→ for one frame; click two markers to snap."
        >
          Drag tile or lane to nudge · pin to anchor · click two markers to snap
        </span>
      </div>

      {/* Live previews fill the available height between toolbar and timeline. */}
      {videos.length > 0 && (
        <LivePreviewRow
          group={group}
          videos={videos}
          anchorMemberId={anchorMemberId}
          setAnchorMemberId={setAnchorMemberId}
          videoRefs={videoRefs}
          pendingOffsets={pendingOffsets}
          setPendingOffsets={setPendingOffsets}
          focusedMemberId={focusedMemberId}
          setFocusedMemberId={setFocusedMemberId}
        />
      )}

      {/* Visual alignment editor */}
      {videos.length > 0 && (
        <MultiLaneSyncTimeline
          group={group}
          videos={videos}
          anchorMemberId={anchorMemberId}
          setAnchorMemberId={setAnchorMemberId}
          pendingOffsets={pendingOffsets}
          setPendingOffsets={setPendingOffsets}
          focusedMemberId={focusedMemberId}
          setFocusedMemberId={setFocusedMemberId}
        />
      )}
    </div>
  );
}
