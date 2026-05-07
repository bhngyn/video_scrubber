import { useEffect, useMemo } from "react";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions,
} from "@tanstack/react-query";

import { api } from "./api";
import type {
  AssemblyCreate,
  AssemblyRead,
  AssemblySegmentCreate,
  AssemblySegmentFromMarker,
  AssemblySegmentRead,
  AssemblySegmentUpdate,
  AssemblyUpdate,
  AutoClusters,
  BackfillStatus,
  DetectionSummary,
  DetectionsAtFrame,
  DuplicateOfInfo,
  IdentityRead,
  IdentityWithMembers,
  IncidentCreate,
  IncidentDuplicates,
  IncidentRead,
  IncidentRepeatedSegments,
  IncidentSceneMatches,
  IncidentSummary,
  IncidentUpdate,
  JobRead,
  JobsSummary,
  MarkerCategoryCreate,
  MarkerCategoryRead,
  MarkerCategoryUpdate,
  MarkerCreate,
  MarkerRead,
  MarkerUpdate,
  ProxyDataRootInfo,
  ProxyDataRootUpdateResult,
  ProxyNukeResult,
  ProxyStorageStats,
  SyncGroupCreate,
  SyncGroupRead,
  SyncMemberRead,
  TestVideoEntry,
  VideoRead,
  VisionStatus,
  VisualSearchResults,
  WorkersStatus,
} from "./types";

const k = {
  incidents: ["incidents"] as const,
  incident: (id: string) => ["incident", id] as const,
  videos: (incidentId: string) => ["incident", incidentId, "videos"] as const,
  video: (id: string) => ["video", id] as const,
  jobs: (videoId: string) => ["video", videoId, "jobs"] as const,
  testVideos: (incidentId: string) => ["incident", incidentId, "test-videos"] as const,
  markers: (videoId: string) => ["video", videoId, "markers"] as const,
  markerCategories: ["marker-categories"] as const,
  syncGroups: (incidentId: string) => ["incident", incidentId, "sync-groups"] as const,
  syncGroup: (id: string) => ["sync-group", id] as const,
  assemblies: (incidentId: string) => ["incident", incidentId, "assemblies"] as const,
  assembly: (id: string) => ["assembly", id] as const,
  sceneMatches: (incidentId: string, threshold: number) =>
    ["incident", incidentId, "scene-matches", threshold] as const,
  repeats: (incidentId: string, threshold: number, minSegmentSeconds: number) =>
    [
      "incident",
      incidentId,
      "repeats",
      threshold,
      minSegmentSeconds,
    ] as const,
  duplicates: (incidentId: string) =>
    ["incident", incidentId, "duplicates"] as const,
  duplicateOf: (videoId: string) => ["video", videoId, "duplicate-of"] as const,
  incidentMarkers: (incidentId: string) =>
    ["incident", incidentId, "all-markers"] as const,
  proxyStorage: ["diag", "storage"] as const,
  proxyDataRoot: ["diag", "proxy-data-root"] as const,
};

export function useIncidents() {
  return useQuery({
    queryKey: k.incidents,
    queryFn: () => api.get<IncidentSummary[]>("/api/incidents"),
  });
}

export function useIncident(id: string) {
  return useQuery({
    queryKey: k.incident(id),
    queryFn: () => api.get<IncidentRead>(`/api/incidents/${id}`),
    enabled: Boolean(id),
  });
}

export function useCreateIncident(
  opts?: Pick<
    UseMutationOptions<IncidentRead, Error, IncidentCreate>,
    "onSuccess" | "onError"
  >
) {
  const qc = useQueryClient();
  return useMutation<IncidentRead, Error, IncidentCreate>({
    mutationFn: (payload) => api.post<IncidentRead>("/api/incidents", payload),
    ...opts,
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: k.incidents });
      opts?.onSuccess?.(...args);
    },
  });
}

export function useUpdateIncident(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: IncidentUpdate) =>
      api.patch<IncidentRead>(`/api/incidents/${id}`, payload),
    onSuccess: (data) => {
      qc.setQueryData(k.incident(id), data);
      qc.invalidateQueries({ queryKey: k.incidents });
    },
  });
}

export function useDeleteIncident() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/api/incidents/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.incidents });
    },
  });
}

// ---------------------------------------------------------------------------
// Videos / jobs
// ---------------------------------------------------------------------------

export function useIncidentVideos(incidentId: string, opts?: { pollMs?: number }) {
  return useQuery({
    queryKey: k.videos(incidentId),
    queryFn: () => api.get<VideoRead[]>(`/api/incidents/${incidentId}/videos`),
    enabled: Boolean(incidentId),
    refetchInterval: opts?.pollMs,
  });
}

export function useTestVideos(incidentId: string) {
  return useQuery({
    queryKey: k.testVideos(incidentId),
    queryFn: () => api.get<TestVideoEntry[]>(`/api/incidents/${incidentId}/test-videos`),
    enabled: Boolean(incidentId),
    staleTime: 30_000,
  });
}

/** Public, public-safe feature flags surfaced from /api/flags. The dev-ingest
 *  UI hides itself when ``dev_ingest_from_path`` is false — the backend
 *  already returns an empty test-videos list and rejects the mutation, but
 *  hiding the UI prevents user-confusion ("why doesn't the button work?"). */
export interface AppFlags {
  dev_ingest_from_path: boolean;
  diagnostics_enabled: boolean;
}

export function useFlags() {
  return useQuery({
    queryKey: ["flags"] as const,
    queryFn: () => api.get<AppFlags>("/api/flags"),
    // Flags are env-driven; cache aggressively. They only change on backend
    // restart, which also invalidates EventSource and the SPA reload picks
    // them up.
    staleTime: 60 * 60_000,
  });
}

export function useRegisterFromPath(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (relative_path: string) =>
      api.post<VideoRead>(`/api/incidents/${incidentId}/videos/from-path`, {
        relative_path,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.videos(incidentId) });
      qc.invalidateQueries({ queryKey: k.incidents });
    },
  });
}

export function useUploadVideo(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (file: File): Promise<VideoRead> => {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/incidents/${incidentId}/videos`, {
        method: "POST",
        body: form,
      });
      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`Upload failed (${res.status}): ${txt}`);
      }
      return (await res.json()) as VideoRead;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.videos(incidentId) });
      qc.invalidateQueries({ queryKey: k.incidents });
    },
  });
}

export function useDeleteVideo(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (videoId: string) => api.del<void>(`/api/videos/${videoId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.videos(incidentId) });
      qc.invalidateQueries({ queryKey: k.incidents });
    },
  });
}

/**
 * Force-restart the entire ingest pipeline for a video. Resets every
 * non-ready row to pending AND creates any expected rows that are missing
 * (DB corruption mid-ingest can leave a video with only hash+probe and no
 * downstream rows; a job-level requeue can't recover from that).
 */
export function useRestartVideoIngest(videoId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post<{ ok: boolean; requeued: number; created: string[] }>(
        `/api/_diag/videos/${videoId}/restart-ingest`,
        {},
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.jobs(videoId) });
    },
  });
}

export function useVideoJobs(videoId: string, opts?: { pollMs?: number }) {
  return useQuery({
    queryKey: k.jobs(videoId),
    queryFn: () => api.get<JobRead[]>(`/api/videos/${videoId}/jobs`),
    enabled: Boolean(videoId),
    refetchInterval: opts?.pollMs ?? 1500,
  });
}

/**
 * Reactive map of `videoId → jobs[]` for every video in the list. Each video
 * gets its own React Query subscription, so SSE pushes (via
 * `useIncidentJobsLive`) trigger renders of any consumer that reads from
 * this map. The Case Board's MasterTimeline uses it to compute lane
 * readiness without polling.
 */
export function useJobsByVideo(videoIds: string[]): Map<string, JobRead[]> {
  const queries = useQueries({
    queries: videoIds.map((id) => ({
      queryKey: k.jobs(id),
      queryFn: () => api.get<JobRead[]>(`/api/videos/${id}/jobs`),
      enabled: Boolean(id),
      // Long stale time — SSE keeps the cache fresh; the queries here are
      // just for the subscription side effect.
      staleTime: 30_000,
    })),
  });
  return useMemo(() => {
    const map = new Map<string, JobRead[]>();
    queries.forEach((q, i) => {
      if (q.data) map.set(videoIds[i], q.data);
    });
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queries.map((q) => q.dataUpdatedAt).join(",")]);
}

// ---------------------------------------------------------------------------
// Sync groups
// ---------------------------------------------------------------------------

export function useSyncGroups(incidentId: string) {
  return useQuery({
    queryKey: k.syncGroups(incidentId),
    queryFn: () => api.get<SyncGroupRead[]>(`/api/incidents/${incidentId}/sync-groups`),
    enabled: Boolean(incidentId),
  });
}

export function useSyncGroup(id: string) {
  return useQuery({
    queryKey: k.syncGroup(id),
    queryFn: () => api.get<SyncGroupRead>(`/api/sync-groups/${id}`),
    enabled: Boolean(id),
  });
}

export function useCreateSyncGroup(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: SyncGroupCreate) =>
      api.post<SyncGroupRead>(`/api/incidents/${incidentId}/sync-groups`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.syncGroups(incidentId) });
    },
  });
}

export function useDeleteSyncGroup(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/api/sync-groups/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.syncGroups(incidentId) });
    },
  });
}

export function useUpdateSyncMember(groupId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, offset_frames }: { id: string; offset_frames: number }) =>
      api.patch<SyncMemberRead>(`/api/sync-members/${id}`, { offset_frames }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.syncGroup(groupId) });
    },
  });
}

export function useBatchUpdateSyncMembers(groupId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (updates: { id: string; offset_frames: number }[]) =>
      Promise.allSettled(
        updates.map((u) =>
          api.patch<SyncMemberRead>(`/api/sync-members/${u.id}`, {
            offset_frames: u.offset_frames,
          }),
        ),
      ),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: k.syncGroup(groupId) });
    },
  });
}

// ---------------------------------------------------------------------------
// Assemblies
// ---------------------------------------------------------------------------

export function useAssemblies(incidentId: string) {
  return useQuery({
    queryKey: k.assemblies(incidentId),
    queryFn: () => api.get<AssemblyRead[]>(`/api/incidents/${incidentId}/assemblies`),
    enabled: Boolean(incidentId),
  });
}

export function useAssembly(id: string) {
  return useQuery({
    queryKey: k.assembly(id),
    queryFn: () => api.get<AssemblyRead>(`/api/assemblies/${id}`),
    enabled: Boolean(id),
  });
}

export function useCreateAssembly(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: AssemblyCreate) =>
      api.post<AssemblyRead>(`/api/incidents/${incidentId}/assemblies`, payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.assemblies(incidentId) });
    },
  });
}

export function useUpdateAssembly(id: string, incidentId?: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: AssemblyUpdate) =>
      api.patch<AssemblyRead>(`/api/assemblies/${id}`, patch),
    onSuccess: (data) => {
      qc.setQueryData(k.assembly(id), data);
      if (incidentId) qc.invalidateQueries({ queryKey: k.assemblies(incidentId) });
    },
  });
}

export function useDeleteAssembly(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/api/assemblies/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.assemblies(incidentId) });
    },
  });
}

export function useAddAssemblySegment(assemblyId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: AssemblySegmentCreate) =>
      api.post<AssemblySegmentRead>(
        `/api/assemblies/${assemblyId}/segments`,
        payload
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.assembly(assemblyId) });
    },
  });
}

export function useAddAssemblySegmentFromMarker(assemblyId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: AssemblySegmentFromMarker) =>
      api.post<AssemblySegmentRead>(
        `/api/assemblies/${assemblyId}/segments/from-marker`,
        payload
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.assembly(assemblyId) });
    },
  });
}

export function useUpdateAssemblySegment(assemblyId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: AssemblySegmentUpdate }) =>
      api.patch<AssemblySegmentRead>(`/api/assembly-segments/${id}`, patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.assembly(assemblyId) });
    },
  });
}

export function useDeleteAssemblySegment(assemblyId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/api/assembly-segments/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.assembly(assemblyId) });
    },
  });
}

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

export function useMarkers(videoId: string) {
  return useQuery({
    queryKey: k.markers(videoId),
    queryFn: () => api.get<MarkerRead[]>(`/api/videos/${videoId}/markers`),
    enabled: Boolean(videoId),
    staleTime: 5_000,
  });
}

/** Invalidate every incident's `all-markers` aggregate cache. Marker
 *  mutations don't carry the incident id, so we predicate-match instead.
 *  Cheap: typically one or zero entries match in a session. Without this,
 *  the All-Markers tab and command palette show stale data for ~30 s after
 *  any marker edit. */
function invalidateIncidentMarkerAggregates(qc: QueryClient): void {
  qc.invalidateQueries({
    predicate: (q) => {
      const k = q.queryKey;
      return Array.isArray(k) && k[0] === "incident" && k[2] === "all-markers";
    },
  });
}

export function useCreateMarker(videoId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: MarkerCreate) =>
      api.post<MarkerRead>(`/api/videos/${videoId}/markers`, payload),
    onSuccess: (created) => {
      qc.setQueryData<MarkerRead[]>(k.markers(videoId), (prev) =>
        prev ? [...prev, created] : [created]
      );
      invalidateIncidentMarkerAggregates(qc);
    },
  });
}

export function useUpdateMarker(videoId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: MarkerUpdate }) =>
      api.patch<MarkerRead>(`/api/markers/${id}`, patch),
    onSuccess: (updated) => {
      qc.setQueryData<MarkerRead[]>(k.markers(videoId), (prev) =>
        prev ? prev.map((m) => (m.id === updated.id ? updated : m)) : [updated]
      );
      invalidateIncidentMarkerAggregates(qc);
    },
  });
}

export function useDeleteMarker(videoId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/api/markers/${id}`),
    onSuccess: (_data, id) => {
      qc.setQueryData<MarkerRead[]>(k.markers(videoId), (prev) =>
        prev ? prev.filter((m) => m.id !== id) : prev
      );
      invalidateIncidentMarkerAggregates(qc);
    },
  });
}

// ---------------------------------------------------------------------------
// Marker categories (global registry, edited in /settings)
// ---------------------------------------------------------------------------

export function useMarkerCategories() {
  return useQuery({
    queryKey: k.markerCategories,
    queryFn: () => api.get<MarkerCategoryRead[]>("/api/marker-categories"),
    staleTime: 60_000,
  });
}

export function useCreateMarkerCategory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: MarkerCategoryCreate) =>
      api.post<MarkerCategoryRead>("/api/marker-categories", payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.markerCategories });
    },
  });
}

export function useUpdateMarkerCategory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: MarkerCategoryUpdate }) =>
      api.patch<MarkerCategoryRead>(`/api/marker-categories/${id}`, patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.markerCategories });
      // A color edit triggers a server-side bulk update of marker.color, so
      // invalidate every markers list too.
      qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "video" && q.queryKey[2] === "markers" });
    },
  });
}

export function useDeleteMarkerCategory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/api/marker-categories/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.markerCategories });
    },
  });
}

/**
 * Live job-status feed via SSE. Updates the same query cache as
 * ``useVideoJobs`` so consumers don't have to know which transport they're on.
 *
 * Closes the EventSource cleanly on unmount or videoId change. Polling stays
 * enabled at a long interval as a safety net for missed events on reconnect.
 */
export function useJobsLive(
  videoId: string,
  options?: { enabled?: boolean }
) {
  const qc = useQueryClient();
  const enabled = options?.enabled !== false && Boolean(videoId);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const url = `/api/videos/${videoId}/jobs/stream`;
    const es = new EventSource(url);

    const onSnapshot = (ev: MessageEvent) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { jobs: JobRead[] };
        (qc as QueryClient).setQueryData<JobRead[]>(
          ["video", videoId, "jobs"],
          data.jobs
        );
      } catch {
        /* swallow malformed events */
      }
    };
    // EventSource auto-reconnects on transient drops; an ``error`` event with
    // ``readyState === CLOSED`` means the browser has given up. Invalidate so
    // the polling fallback (useVideoJobs, 30s) takes over until the next
    // mount cycle reopens the stream.
    const onError = () => {
      if (es.readyState === EventSource.CLOSED) {
        (qc as QueryClient).invalidateQueries({
          queryKey: ["video", videoId, "jobs"],
        });
      }
    };
    es.addEventListener("snapshot", onSnapshot as EventListener);
    es.addEventListener("error", onError);

    return () => {
      es.removeEventListener("snapshot", onSnapshot as EventListener);
      es.removeEventListener("error", onError);
      es.close();
    };
  }, [videoId, enabled, qc]);
}

/**
 * Live job-status feed for *every* video in an incident, multiplexed over a
 * single EventSource. Browsers cap concurrent SSE connections at ~6 per
 * origin, so opening one per video stalls the UI past ~5 videos. This hook
 * is the incident-scoped fix: open one stream, fan its snapshots out into the
 * same per-video query caches that ``useJobsLive`` writes.
 */
export function useIncidentJobsLive(
  incidentId: string,
  options?: { enabled?: boolean }
) {
  const qc = useQueryClient();
  const enabled = options?.enabled !== false && Boolean(incidentId);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const url = `/api/incidents/${incidentId}/jobs/stream`;
    const es = new EventSource(url);
    // Track which videos we've seen so we can detect newly-arrived ones
    // (incident gained a video → invalidate aggregates) and disappearing ones
    // (incident lost a video → drop the per-video jobs cache so consumers
    // don't display ghost ingest progress for a deleted video). Per
    // CLAUDE.md, the backend stream emits ``[]`` for videos that disappear.
    const seenVideoIds = new Set<string>();

    const onSnapshot = (ev: MessageEvent) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          videos: Record<string, JobRead[]>;
        };
        const snapshot = data.videos ?? {};

        // The backend stream emits *deltas* — only videos whose digest
        // changed since the last tick — and uses an explicit empty-list
        // payload to signal deletion. Absence from a tick means
        // "unchanged", NOT "deleted"; treating it as deletion wipes the
        // peer videos' jobs cache every time any one video's status
        // flips, which is what made the strip appear frozen during ingest.
        let phashFlippedReady = false;
        let videoSetChanged = false;

        // Detect phash ready transitions before mutating caches so a
        // peer's overwritten cache can't change the prev-state lookup.
        for (const [videoId, jobs] of Object.entries(snapshot)) {
          const prev = (qc as QueryClient).getQueryData<JobRead[]>([
            "video",
            videoId,
            "jobs",
          ]);
          const prevPhash = prev?.find((j) => j.kind === "phash");
          const nextPhash = jobs.find((j) => j.kind === "phash");
          if (nextPhash?.status === "ready" && prevPhash?.status !== "ready") {
            phashFlippedReady = true;
          }
        }

        for (const [videoId, jobs] of Object.entries(snapshot)) {
          if (jobs.length === 0) {
            // Backend's explicit "this video is gone" signal.
            if (seenVideoIds.has(videoId)) {
              (qc as QueryClient).removeQueries({
                queryKey: ["video", videoId, "jobs"],
              });
              (qc as QueryClient).removeQueries({
                queryKey: ["video", videoId, "markers"],
              });
              seenVideoIds.delete(videoId);
              videoSetChanged = true;
            }
            continue;
          }
          if (!seenVideoIds.has(videoId)) videoSetChanged = true;
          (qc as QueryClient).setQueryData<JobRead[]>(
            ["video", videoId, "jobs"],
            jobs,
          );
          seenVideoIds.add(videoId);
        }

        if (videoSetChanged) {
          (qc as QueryClient).invalidateQueries({
            queryKey: ["incident", incidentId, "videos"],
          });
          (qc as QueryClient).invalidateQueries({
            queryKey: ["incident", incidentId, "all-markers"],
          });
        }
        if (phashFlippedReady) {
          // Threshold is part of the cache key, so invalidate by predicate
          // matching the path prefix rather than the exact key.
          (qc as QueryClient).invalidateQueries({
            predicate: (q) => {
              const k = q.queryKey;
              return (
                Array.isArray(k) &&
                k[0] === "incident" &&
                k[1] === incidentId &&
                k[2] === "scene-matches"
              );
            },
          });
        }
      } catch {
        /* swallow malformed events */
      }
    };
    const onError = () => {
      if (es.readyState === EventSource.CLOSED) {
        // Permanent disconnect — invalidate the incident's job aggregates so
        // the polling fallback picks up state until the stream reopens.
        (qc as QueryClient).invalidateQueries({
          predicate: (q) =>
            Array.isArray(q.queryKey) &&
            q.queryKey[0] === "video" &&
            q.queryKey[2] === "jobs",
        });
      }
    };
    es.addEventListener("snapshot", onSnapshot as EventListener);
    es.addEventListener("error", onError);

    return () => {
      es.removeEventListener("snapshot", onSnapshot as EventListener);
      es.removeEventListener("error", onError);
      es.close();
    };
  }, [incidentId, enabled, qc]);
}

// ---------------------------------------------------------------------------
// Cross-video scene-match suggestions (DINOv2 cosine similarity)
// ---------------------------------------------------------------------------

/**
 * Fetches the cross-video scene-match suggestions for an incident.
 *
 * The backend runs all-pairs cosine similarity over DINOv2 frame embeddings
 * (``video_frame_embeddings`` table, written by the ``vision`` ingest job).
 * Sub-second via NumPy BLAS at single-investigator scale. The query depends
 * on every video's ``vision`` job having completed; ``useIncidentJobsLive``
 * invalidates this key whenever any video's ``vision`` flips to ``ready``,
 * so the UI refreshes within one SSE tick of the last peer landing. The 60s
 * ``staleTime`` is the fallback when SSE drops.
 *
 * The ``threshold`` param (cosine 0..1, higher = stronger) is included in
 * the query key so the chip's slider re-fetches without invalidating prior
 * results — switching back to a previously-viewed threshold is instant.
 */
export function useIncidentSceneMatches(
  incidentId: string,
  threshold: number = 0.85,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: k.sceneMatches(incidentId, threshold),
    queryFn: () =>
      api.get<IncidentSceneMatches>(
        `/api/incidents/${incidentId}/scene-matches?threshold=${threshold}`
      ),
    enabled: (options?.enabled ?? true) && Boolean(incidentId),
    staleTime: 60_000,
  });
}

/**
 * Fetches the per-incident repeated-segment groups (self + cross-video).
 *
 * Backend uses brute-force pHash Hamming over ``video_phashes`` rows for
 * the incident; sub-second at single-investigator scale. The query depends
 * on every video's ``phash`` job having completed, but unlike scene-matches
 * we don't piggy-back on the SSE invalidation — phash typically settles
 * during ingest and the result is stable from then on. The 60s staleTime
 * matches scene-matches so navigating between tabs feels equivalent.
 *
 * ``threshold`` (Hamming, lower = stricter) and ``minSegmentSeconds`` are
 * both included in the query key so the panel's sliders re-fetch without
 * invalidating prior results — a previously-tried setting reappears
 * instantly.
 */
export function useIncidentRepeats(
  incidentId: string,
  threshold: number = 8,
  minSegmentSeconds: number = 10,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: k.repeats(incidentId, threshold, minSegmentSeconds),
    queryFn: () =>
      api.get<IncidentRepeatedSegments>(
        `/api/incidents/${incidentId}/repeated-segments?threshold=${threshold}&min_segment_seconds=${minSegmentSeconds}`
      ),
    enabled: (options?.enabled ?? true) && Boolean(incidentId),
    staleTime: 60_000,
  });
}

/**
 * Per-incident byte-identical duplicates (same SHA-256). Surfaces the
 * "I uploaded the same file twice" case that pollutes scene-match results
 * with trivially-perfect hits. Result only changes on upload/delete, so a
 * 30s staleTime is comfortable.
 */
export function useIncidentDuplicates(
  incidentId: string,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: k.duplicates(incidentId),
    queryFn: () =>
      api.get<IncidentDuplicates>(`/api/incidents/${incidentId}/duplicates`),
    enabled: (options?.enabled ?? true) && Boolean(incidentId),
    staleTime: 30_000,
  });
}

/**
 * Resolves a video's ``duplicate_of_video_id`` pointer into the canonical
 * original's filename + incident name so the chip can render readable text.
 * Pass the duplicate-pointer ID (not the current video's ID) — the hook is
 * disabled when null so it's safe to call unconditionally from a row.
 *
 * The query is keyed by the *target* video id, so two rows that flag the
 * same canonical original share one cache entry.
 */
export function useDuplicateOf(targetVideoId: string | null | undefined) {
  return useQuery({
    queryKey: k.duplicateOf(targetVideoId ?? ""),
    queryFn: () =>
      api.get<DuplicateOfInfo>(`/api/videos/${targetVideoId}/duplicate-of`),
    enabled: Boolean(targetVideoId),
    // Once a duplicate pointer is set it rarely changes; the source video
    // would need to be deleted (FK SET NULL) for it to vanish.
    staleTime: 5 * 60_000,
    // 404 from the backend means the pointer cleared between read and
    // resolve — silently swallow rather than surface as a user error.
    retry: false,
  });
}

/**
 * Aggregate every marker across every video in an incident into a single
 * list, sorted by start_frame within each video. Used by the All-Markers
 * tab on the Case Board and by the command palette's incident-wide search.
 *
 * Implemented client-side: reuses the per-video markers cache so opening
 * a video review page that's already cached doesn't trigger a duplicate
 * fetch. Each video's markers are fetched in parallel.
 */
export function useIncidentAllMarkers(
  incidentId: string,
  options?: { enabled?: boolean },
) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: k.incidentMarkers(incidentId),
    enabled: (options?.enabled ?? true) && Boolean(incidentId),
    queryFn: async (): Promise<MarkerRead[]> => {
      const videos = await qc.fetchQuery({
        queryKey: k.videos(incidentId),
        queryFn: () =>
          api.get<VideoRead[]>(`/api/incidents/${incidentId}/videos`),
      });
      const lists = await Promise.all(
        videos.map((v) =>
          qc.fetchQuery({
            queryKey: k.markers(v.id),
            queryFn: () =>
              api.get<MarkerRead[]>(`/api/videos/${v.id}/markers`),
            staleTime: 5_000,
          })
        )
      );
      return lists.flat();
    },
    staleTime: 30_000,
  });
}

// ---------------------------------------------------------------------------
// Proxy storage / nuke / regenerate (Settings → "Nuke all proxies" button)
// ---------------------------------------------------------------------------

export function useProxyStorageStats() {
  return useQuery({
    queryKey: k.proxyStorage,
    queryFn: () => api.get<ProxyStorageStats>("/api/_diag/storage"),
    staleTime: 5_000,
  });
}

export function useNukeAllProxies() {
  const qc = useQueryClient();
  return useMutation<ProxyNukeResult, Error, void>({
    mutationFn: () => api.del<ProxyNukeResult>("/api/_diag/proxies"),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.proxyStorage });
      qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === "video" && q.queryKey[2] === "jobs" });
      qc.invalidateQueries({ queryKey: k.incidents });
    },
  });
}

export function useProxyDataRoot(opts?: { refetchInterval?: number | false }) {
  return useQuery({
    queryKey: k.proxyDataRoot,
    queryFn: () => api.get<ProxyDataRootInfo>("/api/_diag/proxy-data-root"),
    staleTime: 5_000,
    refetchInterval: opts?.refetchInterval ?? false,
  });
}

export function useUpdateProxyDataRoot() {
  const qc = useQueryClient();
  return useMutation<ProxyDataRootUpdateResult, Error, { path: string | null }>({
    mutationFn: (payload) =>
      api.patch<ProxyDataRootUpdateResult>("/api/_diag/proxy-data-root", payload),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.proxyDataRoot });
    },
  });
}

export function useRegenerateProxy(videoId: string) {
  const qc = useQueryClient();
  return useMutation<JobRead, Error, { force?: boolean } | void>({
    mutationFn: async (opts) => {
      const force = opts && "force" in opts ? opts.force : false;
      const url = force
        ? `/api/_diag/videos/${videoId}/proxy/regenerate?force=true`
        : `/api/_diag/videos/${videoId}/proxy/regenerate`;
      const res = await api.post<{ job: JobRead }>(url);
      return res.job;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: k.jobs(videoId) });
      qc.invalidateQueries({ queryKey: k.proxyStorage });
    },
  });
}

/**
 * App-wide job-queue summary, fetched as a one-shot first then live-updated
 * via SSE while the page is open. Keeps the queue badge in the app header
 * fresh without each page mounting its own polling loop.
 *
 * The first call hits ``/api/jobs/summary`` (cheap, single round-trip) so the
 * UI has data before the SSE handshake completes; the SSE stream then takes
 * over as the source of truth.
 */
export function useJobsSummary() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["jobs", "summary"] as const,
    queryFn: () => api.get<JobsSummary>("/api/jobs/summary"),
    // SSE keeps it fresh; this is just the initial load.
    staleTime: 5_000,
  });

  useEffect(() => {
    // Defensive: jsdom (test env) and a handful of older browsers lack
    // EventSource. Fall back to the periodic refetch baked into useQuery.
    if (typeof window === "undefined") return;
    if (typeof EventSource === "undefined") return;
    const es = new EventSource("/api/jobs/stream");
    const onSummary = (ev: MessageEvent) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as JobsSummary;
        qc.setQueryData(["jobs", "summary"], data);
      } catch (e) {
        // Ignore malformed payloads — next tick replaces them.
      }
    };
    es.addEventListener("summary", onSummary as EventListener);
    return () => {
      es.removeEventListener("summary", onSummary as EventListener);
      es.close();
    };
  }, [qc]);

  return query;
}

/**
 * Vision-acceleration status — drives the "active / inactive" pill on the
 * Settings page. Refetched periodically (15s) so a freshly-launched host
 * worker shows up without the user needing to reload.
 */
export function useVisionStatus() {
  return useQuery({
    queryKey: ["vision", "status"] as const,
    queryFn: () => api.get<VisionStatus>("/api/vision/status"),
    refetchInterval: 15_000,
    staleTime: 5_000,
  });
}

/**
 * Aggregate liveness check across all workers the app depends on.
 * Drives the persistent warning banner that tells the user *which* worker
 * is missing and *how* to start it. Polls every 15s so a fresh launch is
 * picked up quickly without burning bandwidth.
 */
export function useWorkersStatus() {
  return useQuery({
    queryKey: ["workers", "status"] as const,
    queryFn: () => api.get<WorkersStatus>("/api/workers/status"),
    refetchInterval: 15_000,
    staleTime: 5_000,
  });
}

/**
 * Drives the start/stop/restart buttons in the Settings panel. Backend
 * routes the call through the host vision worker's launchctl shim, so a
 * dead vision worker can't be revived from the UI — falls through with an
 * error message the panel surfaces inline.
 */
export function useControlWorker() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      kind,
      action,
    }: {
      kind: "proxy_worker" | "vision_worker";
      action: "start" | "stop" | "restart";
    }) =>
      api.post<{ ok: boolean; message: string }>(
        `/api/workers/${kind}/${action}`,
        {},
      ),
    onSuccess: () => {
      // Heartbeat freshness window is 60s; without an immediate refetch
      // the pill would lag for up to a full poll interval.
      queryClient.invalidateQueries({ queryKey: ["workers", "status"] });
    },
  });
}

/**
 * Per-job-kind backfill progress — drives the persistent banner that
 * tells the investigator "12 of 47 videos done" while a heavy ingest
 * tier (currently vision; later transcription) churns through pre-
 * existing footage. Polled at 5s; the banner only renders when there's
 * actual outstanding work, so steady-state cost is one cheap query.
 */
export function useBackfillStatus() {
  return useQuery({
    queryKey: ["backfill", "status"] as const,
    queryFn: () => api.get<BackfillStatus>("/api/backfill-status"),
    refetchInterval: 5_000,
    staleTime: 2_000,
  });
}

/**
 * One-shot embedding-based crop search. Server-side ffmpeg extracts the
 * frame, optionally crops to ``bbox``, embeds, runs cosine NN over the
 * library, returns the ranked hits.
 *
 * Mutation rather than query because it's user-triggered (a deliberate
 * "search" gesture), expensive on the backend, and never auto-refetched.
 */
export function useVisualSearchFromFrameRegion() {
  return useMutation({
    mutationFn: (input: {
      video_id: string;
      frame: number;
      bbox?: { x: number; y: number; w: number; h: number };
      threshold?: number;
      top_k?: number;
      exclude_source_video?: boolean;
    }) =>
      api.post<VisualSearchResults>(
        "/api/visual-search/from-frame-region",
        input,
      ),
  });
}

// ---------------------------------------------------------------------------
// Identities (People & Things tab)
// ---------------------------------------------------------------------------

const kIdent = {
  identities: (incidentId: string) =>
    ["incident", incidentId, "identities"] as const,
  identity: (id: string) => ["identity", id] as const,
  autoClusters: (incidentId: string, threshold: number, classes: string | null) =>
    ["incident", incidentId, "auto-clusters", threshold, classes ?? ""] as const,
  detectionSummary: (incidentId: string) =>
    ["incident", incidentId, "detection-summary"] as const,
  detectionsAtFrame: (videoId: string, frame: number) =>
    ["video", videoId, "detections", frame] as const,
};

export function useIdentities(incidentId: string) {
  return useQuery({
    queryKey: kIdent.identities(incidentId),
    queryFn: () =>
      api.get<IdentityRead[]>(`/api/incidents/${incidentId}/identities`),
    enabled: Boolean(incidentId),
    staleTime: 30_000,
  });
}

export function useIdentity(identityId: string | null | undefined) {
  return useQuery({
    queryKey: kIdent.identity(identityId ?? ""),
    queryFn: () =>
      api.get<IdentityWithMembers>(`/api/identities/${identityId}`),
    enabled: Boolean(identityId),
  });
}

export function useCreateIdentity(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: {
      label: string;
      kind?: string;
      color?: string;
      notes?: string;
    }) =>
      api.post<IdentityRead>(
        `/api/incidents/${incidentId}/identities`,
        payload,
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: kIdent.identities(incidentId) });
    },
  });
}

export function useUpdateIdentity(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...payload
    }: {
      id: string;
      label?: string;
      kind?: string;
      color?: string;
      notes?: string;
      locked?: boolean;
    }) => api.patch<IdentityRead>(`/api/identities/${id}`, payload),
    onSuccess: (_data, { id }) => {
      qc.invalidateQueries({ queryKey: kIdent.identities(incidentId) });
      qc.invalidateQueries({ queryKey: kIdent.identity(id) });
    },
  });
}

export function useDeleteIdentity(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del(`/api/identities/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: kIdent.identities(incidentId) });
    },
  });
}

export function useAssignIdentityMembers(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      identityId,
      detectionIds,
      source = "manual",
    }: {
      identityId: string;
      detectionIds: number[];
      source?: "manual" | "auto";
    }) =>
      api.post<{ added: number; moved: number; skipped: number }>(
        `/api/identities/${identityId}/members`,
        { detection_ids: detectionIds, source },
      ),
    onSuccess: (_data, { identityId }) => {
      qc.invalidateQueries({ queryKey: kIdent.identities(incidentId) });
      qc.invalidateQueries({ queryKey: kIdent.identity(identityId) });
      // Auto-clusters change when membership changes (hide_assigned default).
      qc.invalidateQueries({
        queryKey: ["incident", incidentId, "auto-clusters"],
      });
    },
  });
}

export function useExcludeFromIdentity(incidentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      identityId,
      detectionIds,
    }: {
      identityId: string;
      detectionIds: number[];
    }) =>
      api.post<{ added: number; skipped: number }>(
        `/api/identities/${identityId}/exclusions`,
        { detection_ids: detectionIds },
      ),
    onSuccess: (_data, { identityId }) => {
      qc.invalidateQueries({ queryKey: kIdent.identity(identityId) });
      qc.invalidateQueries({
        queryKey: ["incident", incidentId, "auto-clusters"],
      });
    },
  });
}

export function useAutoClusters(
  incidentId: string,
  threshold: number,
  options?: { classes?: string | null; hideAssigned?: boolean },
) {
  return useQuery({
    queryKey: kIdent.autoClusters(
      incidentId,
      threshold,
      options?.classes ?? null,
    ),
    queryFn: () => {
      const params = new URLSearchParams();
      params.set("threshold", String(threshold));
      if (options?.classes) params.set("classes", options.classes);
      if (options?.hideAssigned === false) params.set("hide_assigned", "false");
      return api.get<AutoClusters>(
        `/api/incidents/${incidentId}/auto-clusters?${params.toString()}`,
      );
    },
    enabled: Boolean(incidentId),
    staleTime: 10_000,
  });
}

export function useDetectionSummary(incidentId: string) {
  return useQuery({
    queryKey: kIdent.detectionSummary(incidentId),
    queryFn: () =>
      api.get<DetectionSummary>(
        `/api/incidents/${incidentId}/detection-summary`,
      ),
    enabled: Boolean(incidentId),
    staleTime: 30_000,
  });
}

export function useDetectionsAtFrame(
  videoId: string,
  frame: number,
  radius = 15,
) {
  return useQuery({
    queryKey: kIdent.detectionsAtFrame(videoId, frame),
    queryFn: () =>
      api.get<DetectionsAtFrame>(
        `/api/videos/${videoId}/detections?frame=${frame}&radius=${radius}`,
      ),
    enabled: Boolean(videoId) && frame >= 0,
    staleTime: 5_000,
  });
}

/** Image-upload search — same shape, same panel. */
export function useVisualSearchFromImage() {
  return useMutation({
    mutationFn: async (input: {
      file: File;
      threshold?: number;
      top_k?: number;
      classes?: string;
    }) => {
      const fd = new FormData();
      fd.append("image", input.file);
      if (input.threshold != null) fd.append("threshold", String(input.threshold));
      if (input.top_k != null) fd.append("top_k", String(input.top_k));
      if (input.classes) fd.append("classes", input.classes);
      const res = await fetch("/api/visual-search/from-image", {
        method: "POST",
        body: fd,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Visual search failed (${res.status}): ${text}`);
      }
      return (await res.json()) as VisualSearchResults;
    },
  });
}
