/**
 * Left rail markers panel: tabs (All / Points / Segments), search, list.
 * Click a row to seek + select. Double-click to focus the edit form.
 */
import { useState } from "react";
import { Tag } from "lucide-react";

import { cn } from "@/lib/cn";
import { paletteEntryFor, type MarkerRead } from "@/lib/types";
import { formatFrameLabel, formatTimecode } from "@/util/frames";
import { useMarkerSelection } from "@/store/markers";
import { usePlayhead } from "@/store/playhead";

interface MarkersPanelProps {
  markers: MarkerRead[];
}

export function MarkersPanel({ markers }: MarkersPanelProps) {
  const [tab, setTab] = useState<"all" | "point" | "segment">("all");
  const [q, setQ] = useState("");
  const selectedId = useMarkerSelection((s) => s.selectedId);
  const setSelected = useMarkerSelection((s) => s.setSelected);

  const filtered = markers.filter((m) => {
    if (tab === "point" && m.kind !== "point") return false;
    if (tab === "segment" && m.kind !== "segment") return false;
    if (q) {
      const needle = q.toLowerCase();
      if (
        !m.label.toLowerCase().includes(needle) &&
        !m.description.toLowerCase().includes(needle)
      )
        return false;
    }
    return true;
  });

  const counts = {
    all: markers.length,
    point: markers.filter((m) => m.kind === "point").length,
    segment: markers.filter((m) => m.kind === "segment").length,
  };

  return (
    <aside className="w-[260px] border-r border-border bg-panel flex flex-col">
      <div className="px-3 py-2 border-b border-border">
        <div className="flex gap-1 mb-2">
          <Tab label={`All ${counts.all}`} active={tab === "all"} onClick={() => setTab("all")} />
          <Tab label={`Points ${counts.point}`} active={tab === "point"} onClick={() => setTab("point")} />
          <Tab label={`Segments ${counts.segment}`} active={tab === "segment"} onClick={() => setTab("segment")} />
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
            const palette = paletteEntryFor(m.category);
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

      <div className="px-3 py-2 border-t border-border text-xs text-ink-tertiary flex items-center gap-1">
        <Tag size={10} />
        <span>M = point · I/O = segment · Del = remove</span>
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
