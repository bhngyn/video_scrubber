/**
 * Horizontal strip of preview tiles, one per source video at the current
 * playhead position. Shared between the sync timeline and the assembly
 * editor — they pass in different mappings of "which source frame for which
 * video at this playhead."
 */
import { PreviewTile } from "./PreviewTile";

export interface CompareItem {
  key: string;
  incidentId: string;
  videoId: string;
  sourceFrame: number;
  sourceFps: number;
  label: string;
  accentColor?: string;
}

interface Props {
  items: CompareItem[];
  /** Optional summary shown when nothing overlaps the playhead. */
  emptyHint?: string;
}

export function PlayheadCompareStrip({ items, emptyHint }: Props) {
  if (items.length === 0) {
    return (
      <div className="px-3 py-3 text-xs text-ink-tertiary">
        {emptyHint ?? "Nothing at the playhead. Move the line to a position with clips."}
      </div>
    );
  }
  return (
    <div className="px-3 py-2 flex items-stretch gap-2 overflow-x-auto">
      {items.map((item) => (
        <PreviewTile
          key={item.key}
          incidentId={item.incidentId}
          videoId={item.videoId}
          sourceFrame={item.sourceFrame}
          sourceFps={item.sourceFps}
          label={item.label}
          accentColor={item.accentColor}
        />
      ))}
    </div>
  );
}
