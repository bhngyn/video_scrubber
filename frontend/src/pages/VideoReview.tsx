import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { ChevronLeft, Copy, RotateCcw } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Player } from "@/player/Player";
import { Timeline } from "@/timeline/Timeline";
import { MarkersPanel } from "@/components/MarkersPanel";
import { MarkerEditPanel } from "@/components/MarkerEditPanel";
import { MarkerToolbar } from "@/components/MarkerToolbar";
import { MatchSourceBanner } from "@/components/MatchSourceBanner";
import { SceneMatchStrip } from "@/components/SceneMatchStrip";
import { MultiAnglePlayer } from "@/components/MultiAnglePlayer";
import { ShortcutHelp } from "@/components/ShortcutHelp";
import { UnifiedSearchPanel } from "@/components/UnifiedSearchPanel";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { computeMoments } from "@/lib/moments";
import { useIncidentSceneMatches } from "@/lib/queries";
import {
  useCreateMarker,
  useDeleteMarker,
  useIncident,
  useJobsLive,
  useMarkerCategories,
  useMarkers,
  useRegenerateProxy,
  useVideoJobs,
} from "@/lib/queries";
import { api } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";
import { usePlayhead, useViewport, frameToPx } from "@/store/playhead";
import { useMarkerSelection } from "@/store/markers";
import { useSpikesStore } from "@/store/spikes";
import { useSpikes, nextSpike, prevSpike } from "@/timeline/spikes";
import {
  DEFAULT_MARKER_CATEGORY,
  DEFAULT_MARKER_COLOR,
  type MarkerCreate,
  type VideoRead,
} from "@/lib/types";
import { frameToTime } from "@/util/frames";

export default function VideoReview() {
  const { id: incidentId = "", videoId = "" } = useParams<{
    id: string;
    videoId: string;
  }>();

  const { data: incident } = useIncident(incidentId);
  const { data: video } = useQuery({
    queryKey: ["video", videoId],
    queryFn: () => api.get<VideoRead>(`/api/videos/${videoId}`),
    enabled: Boolean(videoId),
  });

  useJobsLive(videoId);
  const { data: jobs = [] } = useVideoJobs(videoId, { pollMs: 5000 });
  const { data: markers = [] } = useMarkers(videoId);
  const { data: categories } = useMarkerCategories();

  const createMarker = useCreateMarker(videoId);
  const deleteMarker = useDeleteMarker(videoId);
  const regenerateProxy = useRegenerateProxy(videoId);

  // Most recent default; live registry first, then hardcoded fallback.
  const defaultCategoryRef = useRef({
    slug: DEFAULT_MARKER_CATEGORY,
    color: DEFAULT_MARKER_COLOR,
  });
  useEffect(() => {
    if (categories && categories.length > 0) {
      defaultCategoryRef.current = {
        slug: categories[0].slug,
        color: categories[0].color,
      };
    }
  }, [categories]);

  // Audio spikes — detect once per video load, mirror into a Zustand store so
  // the keyboard handler (which runs outside React) can read the latest list.
  const spikeResult = useSpikes(incidentId, videoId);
  useEffect(() => {
    useSpikesStore.getState().set(spikeResult);
  }, [spikeResult]);

  const [helpOpen, setHelpOpen] = useState(false);
  /** Frame at which the user invoked Shift+F to open the unified search panel. */
  const [searchFrame, setSearchFrame] = useState<number | null>(null);
  const [playerError, setPlayerError] = useState<MediaError | null>(null);
  const timelineWrapRef = useRef<HTMLDivElement>(null);

  // Force a re-encode of the proxy. Visible everywhere because the host
  // videotoolbox path has occasionally produced files the browser can't
  // decode; investigators need a one-click recovery without dropping into
  // the diag CLI.
  const onForceReencode = () => {
    if (!video) return;
    if (
      !window.confirm(
        "Re-encode the proxy from the original?\n\n" +
          "Playback will be unavailable for ~30s while the encode runs."
      )
    ) {
      return;
    }
    setPlayerError(null);
    regenerateProxy.mutate({ force: true });
  };
  const markersRef = useRef(markers);
  markersRef.current = markers;

  // Bind probe metadata to the playhead store as soon as it's known.
  useEffect(() => {
    if (!video?.fps) return;
    usePlayhead.getState().setVideoMetadata({
      fps: video.fps,
      frameCount: video.frame_count ?? null,
    });
  }, [video?.id, video?.fps, video?.frame_count]);

  // ---- Deep-link: ?seek=<frame>&marker=<id>&sourceVideo=<id>&sourceFrame=<f> ----
  // The first three are existing patterns from MarkerSummary mini-strip; the
  // sourceVideo/sourceFrame pair is the scene-match suggestion round-trip from
  // MatchSummary's comparison drawer. Apply once after metadata is bound, then
  // strip the params so a refresh doesn't re-seek. Capture the source info
  // first so the banner can render after the params are gone from the URL.
  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkApplied = useRef(false);
  const [matchSource, setMatchSource] = useState<{
    videoId: string;
    frame: number;
  } | null>(null);
  useEffect(() => {
    if (deepLinkApplied.current) return;
    if (!video?.fps) return;

    const seekRaw = searchParams.get("seek");
    const markerId = searchParams.get("marker");
    const sourceVideo = searchParams.get("sourceVideo");
    const sourceFrameRaw = searchParams.get("sourceFrame");
    if (
      seekRaw == null &&
      markerId == null &&
      sourceVideo == null &&
      sourceFrameRaw == null
    ) {
      deepLinkApplied.current = true;
      return;
    }

    const seekFrame = seekRaw != null ? parseInt(seekRaw, 10) : null;
    if (seekFrame != null && Number.isFinite(seekFrame)) {
      usePlayhead.getState().setFrame(seekFrame);
    }
    if (markerId) {
      useMarkerSelection.getState().setSelected(markerId);
    }
    if (sourceVideo && sourceFrameRaw != null) {
      const sf = parseInt(sourceFrameRaw, 10);
      if (Number.isFinite(sf) && sf >= 0) {
        setMatchSource({ videoId: sourceVideo, frame: sf });
      }
    }

    const next = new URLSearchParams(searchParams);
    next.delete("seek");
    next.delete("marker");
    next.delete("sourceVideo");
    next.delete("sourceFrame");
    setSearchParams(next, { replace: true });
    deepLinkApplied.current = true;
  }, [video?.fps, searchParams, setSearchParams]);

  // ---- Marker keyboard shortcuts (M / I / O / Enter / Delete / Esc) ----
  useEffect(() => {
    if (!video?.fps) return;
    const fps = video.fps;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;

      switch (e.key) {
        case "m":
        case "M": {
          e.preventDefault();
          const ph = usePlayhead.getState();
          const def = defaultCategoryRef.current;
          createMarker.mutate(
            {
              kind: "point",
              start_frame: ph.frame,
              start_seconds: ph.seconds,
              label: "",
              category: def.slug,
              color: def.color,
            },
            {
              onSuccess: (m) => useMarkerSelection.getState().setSelected(m.id),
            }
          );
          return;
        }
        case "i":
        case "I": {
          e.preventDefault();
          const ph = usePlayhead.getState();
          useMarkerSelection.getState().setPendingIn(ph.frame, ph.seconds);
          return;
        }
        case "o":
        case "O": {
          e.preventDefault();
          const sel = useMarkerSelection.getState();
          if (sel.pendingInFrame == null) return;
          const ph = usePlayhead.getState();
          const startFrame = Math.min(sel.pendingInFrame, ph.frame);
          const endFrame = Math.max(sel.pendingInFrame, ph.frame);
          const def = defaultCategoryRef.current;
          createMarker.mutate(
            {
              kind: "segment",
              start_frame: startFrame,
              start_seconds: frameToTime(startFrame, fps),
              end_frame: endFrame,
              end_seconds: frameToTime(endFrame, fps),
              label: "",
              category: def.slug,
              color: def.color,
            },
            {
              onSuccess: (m) => useMarkerSelection.getState().setSelected(m.id),
            }
          );
          useMarkerSelection.getState().clearPendingIn();
          return;
        }
        case "Escape":
          if (useMarkerSelection.getState().pendingInFrame != null) {
            e.preventDefault();
            useMarkerSelection.getState().clearPendingIn();
          } else if (useMarkerSelection.getState().selectedId != null) {
            e.preventDefault();
            useMarkerSelection.getState().setSelected(null);
          }
          return;
        case "Delete":
        case "Backspace": {
          const id = useMarkerSelection.getState().selectedId;
          if (!id) return;
          e.preventDefault();
          deleteMarker.mutate(id, {
            onSuccess: () => useMarkerSelection.getState().setSelected(null),
          });
          return;
        }
        case "]": {
          e.preventDefault();
          const r = useSpikesStore.getState().result;
          if (!r) return;
          const ph = usePlayhead.getState();
          const target = nextSpike(r.spikes, ph.seconds);
          if (target) usePlayhead.getState().setSeconds(target.startSeconds);
          return;
        }
        case "[": {
          e.preventDefault();
          const r = useSpikesStore.getState().result;
          if (!r) return;
          const ph = usePlayhead.getState();
          const target = prevSpike(r.spikes, ph.seconds);
          if (target) usePlayhead.getState().setSeconds(target.startSeconds);
          return;
        }
        case "n":
        case "N": {
          e.preventDefault();
          const ms = markersRef.current;
          if (ms.length === 0) return;
          const sorted = [...ms].sort((a, b) => a.start_frame - b.start_frame);
          const ph = usePlayhead.getState();
          const next = sorted.find((m) => m.start_frame > ph.frame);
          if (next) {
            usePlayhead.getState().setFrame(next.start_frame);
            useMarkerSelection.getState().setSelected(next.id);
          }
          return;
        }
        case "p":
        case "P": {
          e.preventDefault();
          const ms = markersRef.current;
          if (ms.length === 0) return;
          const sorted = [...ms].sort((a, b) => a.start_frame - b.start_frame);
          const ph = usePlayhead.getState();
          let prev = null;
          for (const m of sorted) {
            if (m.start_frame < ph.frame) prev = m;
            else break;
          }
          if (prev) {
            usePlayhead.getState().setFrame(prev.start_frame);
            useMarkerSelection.getState().setSelected(prev.id);
          }
          return;
        }
        case "?": {
          e.preventDefault();
          setHelpOpen((v) => !v);
          return;
        }
        case "F": {
          // Capital F (Shift+F) = "find this frame everywhere".
          // Lowercase f is reserved for the eventual region-search opener.
          if (!e.shiftKey) return;
          e.preventDefault();
          const ph = usePlayhead.getState();
          setSearchFrame(ph.frame);
          return;
        }
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [video?.fps, createMarker, deleteMarker]);

  // ---- Selected-marker viewport focus ----
  // When a marker becomes selected (via list click, deep-link, or N/P), if
  // its start frame is outside the current viewport, recenter on it.
  const selectedId = useMarkerSelection((s) => s.selectedId);
  useEffect(() => {
    if (!selectedId) return;
    const m = markersRef.current.find((x) => x.id === selectedId);
    if (!m) return;
    const wrap = timelineWrapRef.current;
    if (!wrap) return;
    const w = wrap.getBoundingClientRect().width;
    if (w <= 0) return;
    const vp = useViewport.getState();
    const px = frameToPx(m.start_frame, vp);
    if (px < 0 || px > w) {
      useViewport.getState().centerOnFrame(m.start_frame, w);
    }
  }, [selectedId]);

  if (!incident || !video) {
    return (
      <AppShell>
        <div className="max-w-7xl mx-auto px-6 py-8 text-sm text-ink-tertiary">
          Loading…
        </div>
      </AppShell>
    );
  }

  const proxyJob = jobs.find((j) => j.kind === "proxy");
  const proxyReady = proxyJob?.status === "ready";
  const proxyFailed = proxyJob?.status === "failed";
  const probeReady = jobs.some((j) => j.kind === "probe" && j.status === "ready");
  const proxyPurged = probeReady && !proxyJob;

  return (
    <AppShell
      rightSlot={
        <Link
          to={`/incidents/${incident.id}`}
          className="text-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
        >
          <ChevronLeft size={12} /> back to incident
        </Link>
      }
    >
      {/* Top bar */}
      <div className="border-b border-border px-3 py-1.5 bg-panel flex items-center gap-3 text-xs">
        <span className="text-ink-tertiary">{incident.case_number || "—"}</span>
        <span className="text-ink-tertiary">/</span>
        <span className="font-medium" title={video.original_filename}>
          {truncate(video.original_filename, 64)}
        </span>
        <span className="text-ink-tertiary">·</span>
        <HashBadge hash={video.original_hash} />
        <span className="text-ink-tertiary">·</span>
        <span className="font-mono text-ink-secondary">
          {video.fps ? formatFps(video.fps) + " fps" : "—"}
        </span>
        <span className="text-ink-tertiary">·</span>
        <span className="font-mono text-ink-secondary">
          {video.width && video.height ? `${video.width}×${video.height}` : "—"}
        </span>
        <span className="text-ink-tertiary">·</span>
        <span className="font-mono text-ink-secondary">{video.codec ?? "—"}</span>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onForceReencode}
          disabled={regenerateProxy.isPending || !probeReady}
          title="Re-run the proxy encode from the original. Use if playback is broken or stale."
          className="inline-flex items-center gap-1 h-6 px-2 rounded border border-border text-ink-secondary hover:text-ink-primary hover:bg-page disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <RotateCcw size={11} />
          {regenerateProxy.isPending ? "Queuing…" : "Re-encode proxy"}
        </button>
      </div>

      <div className="flex-1 flex">
        <MarkersPanel
          markers={markers}
          spikeCount={spikeResult?.spikes.length ?? 0}
          onAddMarkersFromSpikes={() => {
            const r = spikeResult;
            const fps = video.fps ?? 30;
            if (!r || r.spikes.length === 0) return;
            for (const sp of r.spikes) {
              const startFrame = Math.floor(sp.startSeconds * fps);
              const endFrame = Math.max(startFrame + 1, Math.floor(sp.endSeconds * fps));
              const payload: MarkerCreate = {
                kind: "segment",
                start_frame: startFrame,
                start_seconds: sp.startSeconds,
                end_frame: endFrame,
                end_seconds: sp.endSeconds,
                label: `audio spike (${sp.peakAmplitude.toFixed(2)})`,
                category: "green",
                color: "#46a758",
              };
              createMarker.mutate(payload);
            }
          }}
        />

        <div className="flex-1 flex flex-col min-w-0">
          {matchSource && (
            <MatchSourceBanner
              incidentId={incident.id}
              sourceVideoId={matchSource.videoId}
              sourceFrame={matchSource.frame}
            />
          )}
          {!probeReady && (
            <div className="m-3 p-4 border border-border rounded bg-panel text-sm text-ink-secondary">
              Waiting for probe…
            </div>
          )}

          {proxyPurged && (
            <div className="m-3 p-4 border border-border rounded bg-panel text-sm text-ink-secondary flex items-center gap-3">
              <div className="flex-1">
                Proxy was purged to reclaim storage. Regenerate it to play this
                video again.
              </div>
              <button
                className="h-7 px-2.5 text-xs rounded bg-accent text-page hover:bg-accent/90 disabled:opacity-60 font-medium"
                onClick={() => regenerateProxy.mutate()}
                disabled={regenerateProxy.isPending}
              >
                {regenerateProxy.isPending ? "Queuing…" : "Regenerate proxy"}
              </button>
            </div>
          )}

          {proxyFailed && (
            <div className="m-3 p-4 border border-status-failed rounded bg-panel text-sm flex items-start gap-3">
              <div className="flex-1 min-w-0">
                <div className="font-medium text-status-failed mb-1">
                  Proxy encode failed
                </div>
                {proxyJob?.error && (
                  <pre className="text-xs text-ink-secondary font-mono whitespace-pre-wrap break-words max-h-32 overflow-auto">
                    {proxyJob.error}
                  </pre>
                )}
                <div className="text-xs text-ink-tertiary mt-2">
                  Job #{proxyJob?.id} · {proxyJob?.attempts ?? 0} attempt
                  {(proxyJob?.attempts ?? 0) === 1 ? "" : "s"}
                </div>
              </div>
              <button
                type="button"
                className="h-7 px-2.5 text-xs rounded bg-accent text-page hover:bg-accent/90 disabled:opacity-60 font-medium shrink-0"
                onClick={onForceReencode}
                disabled={regenerateProxy.isPending}
              >
                {regenerateProxy.isPending ? "Queuing…" : "Retry encode"}
              </button>
            </div>
          )}

          {probeReady && !proxyReady && !proxyPurged && !proxyFailed && (
            <div className="m-3 p-4 border border-border rounded bg-panel text-sm text-ink-secondary">
              Generating proxy… playback will be available once it's ready.
            </div>
          )}

          {proxyReady && (
            <>
              <SceneMatchStrip incidentId={incident.id} videoId={video.id} />
              <div className="relative">
                <Player
                  incidentId={incident.id}
                  videoId={video.id}
                  fps={video.fps ?? 30}
                  duration={video.duration_seconds}
                  onLoadError={setPlayerError}
                />
                {playerError && (
                  <div className="absolute inset-x-0 top-0 m-3 p-3 border border-status-failed rounded bg-panel/95 text-sm flex items-start gap-3 shadow-lg">
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-status-failed mb-0.5">
                        Proxy file unreadable
                      </div>
                      <div className="text-xs text-ink-secondary">
                        The encode is marked ready but the browser can't decode
                        it (code {playerError.code}
                        {playerError.message ? `: ${playerError.message}` : ""}).
                        Re-encode from the original to recover.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="h-7 px-2.5 text-xs rounded bg-accent text-page hover:bg-accent/90 disabled:opacity-60 font-medium shrink-0"
                      onClick={onForceReencode}
                      disabled={regenerateProxy.isPending}
                    >
                      {regenerateProxy.isPending ? "Queuing…" : "Re-encode"}
                    </button>
                  </div>
                )}
              </div>
              <MarkerToolbar
                fps={video.fps ?? 30}
                categories={categories}
                onCreate={(payload) =>
                  createMarker.mutate(payload, {
                    onSuccess: (m) =>
                      useMarkerSelection.getState().setSelected(m.id),
                  })
                }
              />
              <div ref={timelineWrapRef}>
                <Timeline
                  incidentId={incident.id}
                  videoId={video.id}
                  fps={video.fps ?? 30}
                  frameCount={video.frame_count}
                  duration={video.duration_seconds}
                  markers={markers}
                />
              </div>
            </>
          )}
        </div>

        <MarkerEditPanel videoId={video.id} fps={video.fps ?? 30} markers={markers} />
      </div>

      <ShortcutHelp open={helpOpen} onOpenChange={setHelpOpen} />
      <ReviewMultiAngleHost incidentId={incident.id} />
      {searchFrame != null && (
        <div className="fixed top-12 right-0 bottom-0 w-[420px] z-30 border-l border-border bg-page shadow-2xl">
          <UnifiedSearchPanel
            videoId={video.id}
            frame={searchFrame}
            onClose={() => setSearchFrame(null)}
          />
        </div>
      )}
    </AppShell>
  );
}

/** When the user shift-clicks a thumb on the SceneMatchStrip, the
 *  CommandPalette / SceneMatchStrip set `multiAngleMomentId` in the shared
 *  store and route here. We mount MultiAnglePlayer at the page level so it's
 *  available without a Case Board to wrap it. */
function ReviewMultiAngleHost({ incidentId }: { incidentId: string }) {
  const multiAngleMomentId = useCaseBoardSelection((s) => s.multiAngleMomentId);
  const closeMultiAngle = useCaseBoardSelection((s) => s.closeMultiAngle);
  const threshold = useCaseBoardSelection((s) => s.threshold);
  const { data: scene } = useIncidentSceneMatches(incidentId, threshold);
  const moments = scene ? computeMoments(scene) : [];
  const moment = moments.find((m) => m.id === multiAngleMomentId) ?? null;
  return (
    <MultiAnglePlayer
      open={Boolean(multiAngleMomentId)}
      onClose={closeMultiAngle}
      incidentId={incidentId}
      moment={moment}
    />
  );
}

function HashBadge({ hash }: { hash: string | null }) {
  if (!hash) return <span className="text-ink-tertiary font-mono">no hash</span>;
  const short = `${hash.slice(0, 8)}…${hash.slice(-4)}`;
  return (
    <button
      onClick={() => navigator.clipboard.writeText(hash)}
      title={`SHA-256\n${hash}\n(click to copy)`}
      className="font-mono text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
    >
      <Copy size={10} />
      {short}
    </button>
  );
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

function formatFps(fps: number): string {
  if (Math.abs(fps - Math.round(fps)) < 0.001) return String(Math.round(fps));
  return fps.toFixed(3).replace(/\.?0+$/, "");
}
