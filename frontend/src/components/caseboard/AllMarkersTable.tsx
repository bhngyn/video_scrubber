/**
 * Incident-wide markers list — every marker on every video, in one place.
 *
 * Sortable by frame, video, or category. Search filters across label and
 * description (same semantics as the per-video MarkersPanel). Click a row to
 * route into Review at that frame with the marker selected.
 */
import { useMemo, useState } from "react";
import { Search } from "lucide-react";

import {
  useIncidentAllMarkers,
  useIncidentVideos,
  useMarkerCategories,
} from "@/lib/queries";
import { resolveCategory } from "@/lib/types";
import { formatFrameLabel, formatTimecode } from "@/util/frames";
import { CategoryGlyph } from "../CategoryGlyph";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { cn } from "@/lib/cn";
import type { MarkerRead, VideoRead } from "@/lib/types";

interface AllMarkersTableProps {
  incidentId: string;
}

type SortKey = "frame" | "video" | "category";

export function AllMarkersTable({ incidentId }: AllMarkersTableProps) {
  const [q, setQ] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("frame");
  const selectedMarkerId = useCaseBoardSelection((s) => s.selectedMarkerId);

  const { data: markers = [] } = useIncidentAllMarkers(incidentId);
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const { data: categories } = useMarkerCategories();

  const videoById = useMemo(() => {
    const m = new Map<string, VideoRead>();
    for (const v of videos) m.set(v.id, v);
    return m;
  }, [videos]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let rows = markers as MarkerRead[];
    if (needle) {
      rows = rows.filter(
        (m) =>
          m.label.toLowerCase().includes(needle) ||
          m.description.toLowerCase().includes(needle),
      );
    }
    rows = [...rows];
    rows.sort((a, b) => {
      if (sortKey === "frame") return a.start_frame - b.start_frame;
      if (sortKey === "video") {
        const an = videoById.get(a.video_id)?.original_filename ?? "";
        const bn = videoById.get(b.video_id)?.original_filename ?? "";
        return an.localeCompare(bn) || a.start_frame - b.start_frame;
      }
      return a.category.localeCompare(b.category) || a.start_frame - b.start_frame;
    });
    return rows;
  }, [markers, q, sortKey, videoById]);

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-border flex items-center gap-3">
        <span className="text-prose-base text-ink-primary">
          {filtered.length} marker{filtered.length === 1 ? "" : "s"}
        </span>
        <div className="flex-1 relative">
          <Search
            size={12}
            className="absolute left-2 top-1/2 -translate-y-1/2 text-ink-tertiary"
          />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by label or description…"
            className="w-full bg-page border border-border rounded pl-7 pr-2 py-1.5 text-prose-sm text-ink-primary placeholder-ink-tertiary focus:outline-none focus:border-accent-dim"
          />
        </div>
        <SortControl value={sortKey} onChange={setSortKey} />
      </div>
      <ul className="flex-1 overflow-y-auto">
        {filtered.length === 0 && (
          <li className="px-6 py-12 text-center text-prose-sm text-ink-tertiary">
            No markers match.
          </li>
        )}
        {filtered.map((m) => {
          const video = videoById.get(m.video_id);
          const palette = resolveCategory(m.category, categories);
          return (
            <li
              key={m.id}
              className={cn(
                "border-b border-border transition-colors",
                m.id === selectedMarkerId
                  ? "bg-card"
                  : "hover:bg-card/40",
              )}
            >
              <button
                type="button"
                className="w-full flex items-center gap-3 px-4 py-2.5 text-left"
                onClick={() =>
                  useCaseBoardSelection.getState().selectMarker(m.id)
                }
              >
                <CategoryGlyph
                  color={palette.color}
                  icon={palette.icon}
                  size="sm"
                />
                <div className="min-w-0 flex-1">
                  <div className="text-prose-sm text-ink-primary truncate">
                    {m.label || (
                      <span className="text-ink-tertiary">untitled</span>
                    )}
                  </div>
                  {m.description && (
                    <div className="text-prose-xs text-ink-tertiary truncate">
                      {m.description}
                    </div>
                  )}
                </div>
                <div className="text-prose-xs text-ink-tertiary truncate max-w-[24rem]">
                  {video?.original_filename ?? "video"}
                </div>
                <div className="text-prose-xs text-ink-tertiary font-tabular w-32 text-right">
                  {formatTimecode(m.start_seconds)}
                  <span className="text-ink-tertiary/70 ml-2">
                    {formatFrameLabel(m.start_frame)}
                  </span>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function SortControl({
  value,
  onChange,
}: {
  value: SortKey;
  onChange: (k: SortKey) => void;
}) {
  const opts: Array<{ k: SortKey; label: string }> = [
    { k: "frame", label: "Frame" },
    { k: "video", label: "Video" },
    { k: "category", label: "Category" },
  ];
  return (
    <div
      className="inline-flex rounded border border-border overflow-hidden"
      role="radiogroup"
      aria-label="Sort markers"
    >
      {opts.map((o) => (
        <button
          key={o.k}
          type="button"
          role="radio"
          aria-checked={value === o.k}
          onClick={() => onChange(o.k)}
          className={cn(
            "px-2 py-1 text-prose-xs uppercase tracking-wider transition-colors",
            value === o.k
              ? "bg-card text-ink-primary"
              : "text-ink-tertiary hover:text-ink-primary",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
