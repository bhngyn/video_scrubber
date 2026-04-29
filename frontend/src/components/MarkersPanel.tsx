/**
 * Left rail markers panel: tabs (All / Points / Segments), category chip
 * filter, search, list, footer with shortcut hint and the "promote audio
 * spikes to markers" bulk action.
 *
 * Click a row to seek + select. Filters are panel-local — they don't change
 * what's drawn on the timeline.
 */
import { useEffect, useMemo, useState } from "react";
import { Tag, AudioWaveform } from "lucide-react";

import { cn } from "@/lib/cn";
import { useMarkerCategories } from "@/lib/queries";
import { resolveCategory, type MarkerRead } from "@/lib/types";
import { formatFrameLabel, formatTimecode } from "@/util/frames";
import { useMarkerSelection } from "@/store/markers";
import { usePlayhead } from "@/store/playhead";

interface MarkersPanelProps {
  markers: MarkerRead[];
  spikeCount: number;
  onAddMarkersFromSpikes: () => void;
}

export function MarkersPanel({
  markers,
  spikeCount,
  onAddMarkersFromSpikes,
}: MarkersPanelProps) {
  const { data: categories = [] } = useMarkerCategories();
  const allSlugs = useMemo(() => categories.map((c) => c.slug), [categories]);
  const [tab, setTab] = useState<"all" | "point" | "segment">("all");
  const [q, setQ] = useState("");
  const [enabledCats, setEnabledCats] = useState<Set<string> | null>(null);

  // Initialise / extend the filter set as new categories appear.
  useEffect(() => {
    setEnabledCats((prev) => {
      if (prev == null) return new Set(allSlugs);
      const next = new Set(prev);
      for (const s of allSlugs) next.add(s);
      return next;
    });
  }, [allSlugs]);

  const enabled = enabledCats ?? new Set(allSlugs);
  const selectedId = useMarkerSelection((s) => s.selectedId);
  const setSelected = useMarkerSelection((s) => s.setSelected);

  const filtered = useMemo(
    () =>
      markers.filter((m) => {
        if (tab === "point" && m.kind !== "point") return false;
        if (tab === "segment" && m.kind !== "segment") return false;
        if (!enabled.has(m.category)) return false;
        if (q) {
          const needle = q.toLowerCase();
          if (
            !m.label.toLowerCase().includes(needle) &&
            !m.description.toLowerCase().includes(needle)
          )
            return false;
        }
        return true;
      }),
    [markers, tab, q, enabled],
  );

  const counts = {
    all: markers.length,
    point: markers.filter((m) => m.kind === "point").length,
    segment: markers.filter((m) => m.kind === "segment").length,
  };

  const allCatsOn = enabled.size === allSlugs.length;
  const toggleCat = (cat: string) => {
    setEnabledCats((prev) => {
      const base = prev ?? new Set(allSlugs);
      const next = new Set(base);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };
  const resetCats = () => setEnabledCats(new Set(allSlugs));

  return (
    <aside className="w-[260px] border-r border-border bg-panel flex flex-col">
      <div className="px-3 py-2 border-b border-border">
        <div className="flex gap-1 mb-2">
          <Tab label={`All ${counts.all}`} active={tab === "all"} onClick={() => setTab("all")} />
          <Tab label={`Points ${counts.point}`} active={tab === "point"} onClick={() => setTab("point")} />
          <Tab label={`Segments ${counts.segment}`} active={tab === "segment"} onClick={() => setTab("segment")} />
        </div>
        <div className="flex items-center gap-1 mb-2 flex-wrap" role="group" aria-label="Category filter">
          {categories.map((p) => {
            const on = enabled.has(p.slug);
            return (
              <button
                key={p.slug}
                type="button"
                onClick={() => toggleCat(p.slug)}
                title={`${p.label}${on ? "" : " (hidden)"}`}
                className={cn(
                  "w-4 h-4 rounded-full transition-opacity border",
                  on ? "opacity-100 border-transparent" : "opacity-30 border-ink-tertiary",
                )}
                style={{ background: p.color }}
                aria-pressed={on}
              />
            );
          })}
          {!allCatsOn && (
            <button
              type="button"
              onClick={resetCats}
              className="ml-auto text-[10px] text-ink-tertiary hover:text-ink-primary"
            >
              reset
            </button>
          )}
        </div>
        <input
          type="search"
          placeholder="Search label / description"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="w-full"
        />
      </div>

      <div className="flex-1 overflow-y-auto">
        {filtered.length === 0 && (
          <div className="p-4 text-xs text-ink-tertiary">
            {markers.length === 0
              ? "Press M for a point, I/O for a segment."
              : "No markers match that filter."}
          </div>
        )}
        <ul>
          {filtered.map((m) => {
            const palette = resolveCategory(m.category, categories);
            const selected = selectedId === m.id;
            return (
              <li key={m.id}>
                <button
                  onClick={() => {
                    setSelected(m.id);
                    usePlayhead.getState().setFrame(m.start_frame);
                  }}
                  className={cn(
                    "w-full text-left px-3 py-2 border-b border-border hover:bg-card transition-colors",
                    selected && "bg-card"
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className="inline-block w-2 h-2 rounded-full shrink-0"
                      style={{ background: palette.color }}
                      title={palette.label}
                    />
                    <span className="text-xs font-mono text-ink-secondary">
                      {formatTimecode(m.start_seconds)}
                    </span>
                    <span className="text-xs font-mono text-ink-tertiary">
                      {formatFrameLabel(m.start_frame)}
                    </span>
                    {m.kind === "segment" && (
                      <span className="ml-auto text-[10px] uppercase tracking-wider text-ink-tertiary">
                        seg
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-sm font-medium truncate">
                    {m.label || <span className="text-ink-tertiary">untitled</span>}
                  </div>
                  {m.description && (
                    <div className="mt-0.5 text-xs text-ink-tertiary truncate">
                      {m.description}
                    </div>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {spikeCount > 0 && (
        <div className="px-3 py-2 border-t border-border">
          <button
            type="button"
            onClick={onAddMarkersFromSpikes}
            className="w-full inline-flex items-center justify-center gap-1.5 px-2 py-1.5 rounded border border-border hover:border-[#46a758] hover:bg-[rgba(70,167,88,0.08)] text-xs text-ink-secondary hover:text-ink-primary transition-colors"
            title="Create one green segment marker per detected audio spike"
          >
            <AudioWaveform size={12} />
            Add {spikeCount} {spikeCount === 1 ? "marker" : "markers"} from spikes
          </button>
        </div>
      )}

      <div className="px-3 py-2 border-t border-border text-xs text-ink-tertiary flex items-center gap-1">
        <Tag size={10} />
        <span>M point · I/O segment · N/P next/prev · ?</span>
      </div>
    </aside>
  );
}

function Tab({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "px-2.5 py-1 rounded text-xs font-medium transition-colors",
        active
          ? "bg-card text-ink-primary"
          : "text-ink-secondary hover:text-ink-primary hover:bg-card/50"
      )}
    >
      {label}
    </button>
  );
}
