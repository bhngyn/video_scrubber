/**
 * Workspace navigation memory.
 *
 * In v3 the Case Board / Video Review / Sync Review / Assembly Builder /
 * Deliver pages share one chrome (`WorkspaceShell`) with a mode strip:
 * Browse → Mark → Sync → Compose → Deliver. Clicking a mode jumps to a
 * sub-route — but if the investigator was previously editing assembly A
 * and then takes a detour to Sync mode, hitting Compose again should bring
 * them back to assembly A, not to "the most recent assembly in the cache."
 *
 * Per-incident memory: the last video / sync group / assembly the user
 * actively touched. Persisted to sessionStorage so a refresh doesn't
 * forget. Cleared per-incident when the underlying resource is deleted
 * (callers prune via `forgetVideo`, etc.).
 */
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";

export type WorkspaceMode =
  | "browse"
  | "mark"
  | "sync"
  | "compose"
  | "deliver";

interface PerIncident {
  videoId: string | null;
  syncGroupId: string | null;
  assemblyId: string | null;
}

interface WorkspaceState {
  byIncident: Record<string, PerIncident>;
  rememberVideo: (incidentId: string, videoId: string) => void;
  rememberSyncGroup: (incidentId: string, syncGroupId: string) => void;
  rememberAssembly: (incidentId: string, assemblyId: string) => void;
  forgetVideo: (incidentId: string, videoId: string) => void;
  forgetSyncGroup: (incidentId: string, syncGroupId: string) => void;
  forgetAssembly: (incidentId: string, assemblyId: string) => void;
}

const empty: PerIncident = {
  videoId: null,
  syncGroupId: null,
  assemblyId: null,
};

export const useWorkspace = create<WorkspaceState>()(
  persist(
    (set) => ({
      byIncident: {},
      rememberVideo: (incidentId, videoId) =>
        set((s) => ({
          byIncident: {
            ...s.byIncident,
            [incidentId]: {
              ...(s.byIncident[incidentId] ?? empty),
              videoId,
            },
          },
        })),
      rememberSyncGroup: (incidentId, syncGroupId) =>
        set((s) => ({
          byIncident: {
            ...s.byIncident,
            [incidentId]: {
              ...(s.byIncident[incidentId] ?? empty),
              syncGroupId,
            },
          },
        })),
      rememberAssembly: (incidentId, assemblyId) =>
        set((s) => ({
          byIncident: {
            ...s.byIncident,
            [incidentId]: {
              ...(s.byIncident[incidentId] ?? empty),
              assemblyId,
            },
          },
        })),
      forgetVideo: (incidentId, videoId) =>
        set((s) => {
          const cur = s.byIncident[incidentId];
          if (!cur || cur.videoId !== videoId) return s;
          return {
            byIncident: {
              ...s.byIncident,
              [incidentId]: { ...cur, videoId: null },
            },
          };
        }),
      forgetSyncGroup: (incidentId, syncGroupId) =>
        set((s) => {
          const cur = s.byIncident[incidentId];
          if (!cur || cur.syncGroupId !== syncGroupId) return s;
          return {
            byIncident: {
              ...s.byIncident,
              [incidentId]: { ...cur, syncGroupId: null },
            },
          };
        }),
      forgetAssembly: (incidentId, assemblyId) =>
        set((s) => {
          const cur = s.byIncident[incidentId];
          if (!cur || cur.assemblyId !== assemblyId) return s;
          return {
            byIncident: {
              ...s.byIncident,
              [incidentId]: { ...cur, assemblyId: null },
            },
          };
        }),
    }),
    {
      name: "video-explorer:workspace",
      storage: createJSONStorage(() => sessionStorage),
      partialize: (s) => ({ byIncident: s.byIncident }),
    },
  ),
);

export function lastForIncident(
  state: WorkspaceState,
  incidentId: string,
): PerIncident {
  return state.byIncident[incidentId] ?? empty;
}
