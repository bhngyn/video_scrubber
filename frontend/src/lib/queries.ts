import { useEffect } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions,
} from "@tanstack/react-query";

import { api } from "./api";
import type {
  IncidentCreate,
  IncidentRead,
  IncidentSummary,
  IncidentUpdate,
  JobRead,
  MarkerCategoryCreate,
  MarkerCategoryRead,
  MarkerCategoryUpdate,
  MarkerCreate,
  MarkerRead,
  MarkerUpdate,
  ProxyNukeResult,
  ProxyStorageStats,
  SyncGroupCreate,
  SyncGroupRead,
  SyncMemberRead,
  TestVideoEntry,
  VideoRead,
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
  proxyStorage: ["diag", "storage"] as const,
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

export function useVideoJobs(videoId: string, opts?: { pollMs?: number }) {
  return useQuery({
    queryKey: k.jobs(videoId),
    queryFn: () => api.get<JobRead[]>(`/api/videos/${videoId}/jobs`),
    enabled: Boolean(videoId),
    refetchInterval: opts?.pollMs ?? 1500,
  });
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

export function useCreateMarker(videoId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (payload: MarkerCreate) =>
      api.post<MarkerRead>(`/api/videos/${videoId}/markers`, payload),
    onSuccess: (created) => {
      qc.setQueryData<MarkerRead[]>(k.markers(videoId), (prev) =>
        prev ? [...prev, created] : [created]
      );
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
    es.addEventListener("snapshot", onSnapshot as EventListener);

    return () => {
      es.removeEventListener("snapshot", onSnapshot as EventListener);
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

    const onSnapshot = (ev: MessageEvent) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          videos: Record<string, JobRead[]>;
        };
        for (const [videoId, jobs] of Object.entries(data.videos ?? {})) {
          (qc as QueryClient).setQueryData<JobRead[]>(
            ["video", videoId, "jobs"],
            jobs
          );
        }
      } catch {
        /* swallow malformed events */
      }
    };
    es.addEventListener("snapshot", onSnapshot as EventListener);

    return () => {
      es.removeEventListener("snapshot", onSnapshot as EventListener);
      es.close();
    };
  }, [incidentId, enabled, qc]);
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
