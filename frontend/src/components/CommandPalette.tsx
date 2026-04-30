/**
 * Cross-incident command palette — `Cmd/Ctrl+K`.
 *
 * Searches everything in the active incident: markers, videos, sync groups,
 * assemblies, moments. Results are scored by simple substring match weight,
 * grouped by kind in the UI, and routed on Enter. Mounted once at the App
 * level so the keystroke works everywhere.
 *
 * The palette is incident-scoped: it picks up the `:id` route param and only
 * searches inside that incident. On the home page (no incident in scope) it
 * searches across incidents instead.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useNavigate, useParams } from "react-router-dom";
import {
  Film,
  Layers,
  MapPin,
  Search,
  Sparkles,
  Tag,
  Users,
  X,
} from "lucide-react";

import {
  useAssemblies,
  useIncidentVideos,
  useIncidentAllMarkers,
  useIncidents,
  useIncidentSceneMatches,
  useSyncGroups,
} from "@/lib/queries";
import { computeMoments, type Moment } from "@/lib/moments";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";
import { Kbd } from "./Kbd";
import type {
  AssemblyRead,
  IncidentSummary,
  MarkerRead,
  SyncGroupRead,
  VideoRead,
} from "@/lib/types";

type Result =
  | { kind: "video"; id: string; label: string; sub: string; video: VideoRead }
  | { kind: "marker"; id: string; label: string; sub: string; marker: MarkerRead }
  | { kind: "sync-group"; id: string; label: string; sub: string; group: SyncGroupRead }
  | { kind: "assembly"; id: string; label: string; sub: string; assembly: AssemblyRead }
  | {
      kind: "moment";
      id: string;
      label: string;
      sub: string;
      moment: Moment;
      videoIdForRoute: string;
      frameForRoute: number;
    }
  | { kind: "incident"; id: string; label: string; sub: string };

const KIND_META: Record<Result["kind"], { Icon: typeof Film; label: string }> = {
  video: { Icon: Film, label: "Video" },
  marker: { Icon: MapPin, label: "Marker" },
  "sync-group": { Icon: Users, label: "Sync group" },
  assembly: { Icon: Layers, label: "Assembly" },
  moment: { Icon: Sparkles, label: "Matching scene" },
  incident: { Icon: Tag, label: "Incident" },
};

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const { id: incidentId } = useParams<{ id: string }>();
  const threshold = useCaseBoardSelection((s) => s.threshold);

  // Global keyboard listener for Cmd/Ctrl+K. Lives at the document level so it
  // works everywhere; the palette stops bubbling events while open so its own
  // shortcuts (Esc, arrows, Enter) don't leak into page-level handlers.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) {
        const t = e.target as HTMLElement | null;
        if (t?.isContentEditable) return;
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Reset query each time the palette opens so prior text doesn't linger.
  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      const id = setTimeout(() => inputRef.current?.focus(), 0);
      return () => clearTimeout(id);
    }
  }, [open]);

  // Data — the cheap aggregates fire unconditionally (every page that has
  // an incident scope is likely already showing them). The expensive queries
  // — scene-match brute-force and the per-video markers fan-out — gate on
  // `open` so the keystroke is the moment we pay for them. Lighter pages
  // (Settings, IncidentsList) get a fast Cmd+K and don't fund the load.
  const { data: incidents = [] } = useIncidents();
  const { data: videos = [] } = useIncidentVideos(incidentId ?? "");
  const { data: syncGroups = [] } = useSyncGroups(incidentId ?? "");
  const { data: assemblies = [] } = useAssemblies(incidentId ?? "");
  const { data: markers = [] } = useIncidentAllMarkers(incidentId ?? "", {
    enabled: open,
  });
  const { data: sceneMatches } = useIncidentSceneMatches(
    incidentId ?? "",
    threshold,
    { enabled: open },
  );

  const moments = useMemo<Moment[]>(
    () => (sceneMatches ? computeMoments(sceneMatches) : []),
    [sceneMatches]
  );

  const results = useMemo<Result[]>(() => {
    const q = query.trim().toLowerCase();
    const out: Result[] = [];
    if (!incidentId) {
      for (const inc of incidents as IncidentSummary[]) {
        const hay = `${inc.name} ${inc.case_number}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.push({
          kind: "incident",
          id: inc.id,
          label: inc.name || "Untitled incident",
          sub: inc.case_number || "—",
        });
      }
    } else {
      const videoNameById = new Map(
        (videos as VideoRead[]).map((v) => [v.id, v.original_filename])
      );
      for (const v of videos as VideoRead[]) {
        const hay = `${v.original_filename} ${v.original_hash ?? ""}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.push({
          kind: "video",
          id: v.id,
          label: v.original_filename,
          sub: v.original_hash ? `${v.original_hash.slice(0, 8)}…` : "",
          video: v,
        });
      }
      for (const m of markers as MarkerRead[]) {
        const hay = `${m.label} ${m.description}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.push({
          kind: "marker",
          id: m.id,
          label: m.label || "untitled marker",
          sub: `${formatTimecode(m.start_seconds)} · ${
            videoNameById.get(m.video_id) ?? "video"
          }`,
          marker: m,
        });
      }
      for (const g of syncGroups as SyncGroupRead[]) {
        const hay = g.name.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.push({
          kind: "sync-group",
          id: g.id,
          label: g.name || "Untitled sync group",
          sub: `${g.members.length} cameras`,
          group: g,
        });
      }
      for (const a of assemblies as AssemblyRead[]) {
        const hay = a.name.toLowerCase();
        if (q && !hay.includes(q)) continue;
        out.push({
          kind: "assembly",
          id: a.id,
          label: a.name || "Untitled assembly",
          sub: `${a.segments.length} clips · ${a.frame_rate} fps`,
          assembly: a,
        });
      }
      for (const moment of moments) {
        const witnessNames = moment.witnesses
          .map((w) => videoNameById.get(w.video_id) ?? "")
          .filter(Boolean)
          .join(" ");
        const tcLabel = formatTimecode(moment.representative_seconds);
        const hay = `${witnessNames} ${tcLabel}`.toLowerCase();
        if (q && !hay.includes(q)) continue;
        const ref = moment.witnesses[0];
        if (!ref) continue;
        out.push({
          kind: "moment",
          id: moment.id,
          label: `${moment.witness_count} cameras · ${tcLabel}`,
          sub: moment.witnesses
            .slice(0, 3)
            .map((w) => videoNameById.get(w.video_id) ?? "")
            .filter(Boolean)
            .join(" · ") || "matching scene",
          moment,
          videoIdForRoute: ref.video_id,
          frameForRoute: ref.start_frame,
        });
      }
    }

    // Score by where the query appears: prefix > word-boundary > substring.
    if (q) {
      const score = (s: string) => {
        const lc = s.toLowerCase();
        if (lc.startsWith(q)) return 0;
        if (lc.includes(` ${q}`)) return 1;
        return 2;
      };
      out.sort((a, b) => {
        const sa = score(a.label) - score(b.label);
        if (sa !== 0) return sa;
        return a.label.localeCompare(b.label);
      });
    }
    // Cap the rendered list. A 1000-marker incident otherwise renders 1000+
    // DOM nodes inside the palette every keystroke; the keyboard navigation
    // is also unusable past ~50 entries. The cap is generous enough that
    // realistic searches always fit, and unscoped browses are visibly
    // bounded.
    if (out.length > 100) {
      out.length = 100;
    }
    return out;
  }, [incidentId, incidents, videos, markers, syncGroups, assemblies, moments, query]);

  // Bound the active index when results shrink.
  useEffect(() => {
    if (active >= results.length) setActive(Math.max(0, results.length - 1));
  }, [results.length, active]);

  const commit = (r: Result) => {
    setOpen(false);
    switch (r.kind) {
      case "incident":
        navigate(`/incidents/${r.id}`);
        return;
      case "video":
        if (incidentId) navigate(`/incidents/${incidentId}/videos/${r.video.id}`);
        return;
      case "marker":
        if (incidentId)
          navigate(
            `/incidents/${incidentId}/videos/${r.marker.video_id}?seek=${r.marker.start_frame}&marker=${r.marker.id}`
          );
        return;
      case "sync-group":
        if (incidentId) navigate(`/incidents/${incidentId}/sync-groups/${r.id}`);
        return;
      case "assembly":
        if (incidentId) navigate(`/incidents/${incidentId}/assemblies/${r.id}`);
        return;
      case "moment":
        if (incidentId) {
          useCaseBoardSelection.getState().selectMoment(r.id);
          navigate(`/incidents/${incidentId}`);
        }
        return;
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(results.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const r = results[active];
      if (r) commit(r);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm" />
        <Dialog.Content
          className={cn(
            "fixed left-1/2 top-[18vh] -translate-x-1/2 z-50",
            "w-[640px] max-w-[92vw] rounded-lg border border-border bg-card",
            "shadow-[var(--shadow-popover)] focus:outline-none",
          )}
        >
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          <Dialog.Description className="sr-only">
            Search markers, videos, sync groups, assemblies, and matching scenes.
          </Dialog.Description>
          <div className="flex items-center gap-2 px-3 h-11 border-b border-border">
            <Search size={16} className="text-ink-tertiary" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={
                incidentId
                  ? "Search markers, videos, scenes…"
                  : "Search incidents…"
              }
              className="flex-1 bg-transparent outline-none text-sm text-ink-primary placeholder-ink-tertiary"
            />
            <Kbd shortcut="Esc" />
            <Dialog.Close
              aria-label="Close"
              className="text-ink-tertiary hover:text-ink-primary p-1 -m-1"
            >
              <X size={16} />
            </Dialog.Close>
          </div>
          <ul className="max-h-[58vh] overflow-y-auto py-1">
            {results.length === 0 && (
              <li className="px-4 py-6 text-center text-xs text-ink-tertiary">
                {query ? "No matches" : "Start typing to search."}
              </li>
            )}
            {results.map((r, i) => {
              const meta = KIND_META[r.kind];
              const Icon = meta.Icon;
              return (
                <li key={`${r.kind}:${r.id}`}>
                  <button
                    type="button"
                    onMouseEnter={() => setActive(i)}
                    onClick={() => commit(r)}
                    className={cn(
                      "w-full flex items-center gap-3 px-3 py-2 text-left transition-colors",
                      i === active
                        ? "bg-page text-ink-primary"
                        : "text-ink-secondary hover:bg-page/60",
                    )}
                  >
                    <Icon size={14} className="text-ink-tertiary shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium truncate">{r.label}</div>
                      {r.sub && (
                        <div className="text-xs text-ink-tertiary truncate font-tabular">
                          {r.sub}
                        </div>
                      )}
                    </div>
                    <span className="text-[10px] uppercase tracking-wider text-ink-tertiary shrink-0">
                      {meta.label}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center justify-between px-3 h-9 border-t border-border text-[11px] text-ink-tertiary">
            <span className="inline-flex items-center gap-2">
              <Kbd shortcut="↑" />
              <Kbd shortcut="↓" />
              <span>navigate</span>
              <span className="ml-2">·</span>
              <Kbd shortcut="Enter" />
              <span>open</span>
            </span>
            <span className="inline-flex items-center gap-2">
              <Kbd shortcut="Cmd+K" />
              <span>toggle</span>
            </span>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
