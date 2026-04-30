/**
 * Chip rendered next to a video's filename when its SHA-256 matches another
 * already-registered video (regardless of incident). Detection happens server-
 * side in the ``hash`` ingest job, which sets ``duplicate_of_video_id`` on the
 * Video row; this chip resolves that pointer to a readable name + incident.
 *
 * Hidden when the pointer is null, when resolution 404s (target deleted), and
 * when the target lives in this same incident (the per-incident
 * ``IncidentDuplicates`` UI surfaces those richer; we don't want two chips
 * fighting for attention on the same row).
 */
import { Link } from "react-router-dom";
import { Copy } from "lucide-react";

import { useDuplicateOf } from "@/lib/queries";
import { Tip } from "@/components/Tooltip";
import { truncate } from "@/lib/format";

interface DuplicateChipProps {
  duplicateOfVideoId: string | null | undefined;
  /** The current video's incident — used to suppress same-incident chips. */
  currentIncidentId: string;
}

export function DuplicateChip({
  duplicateOfVideoId,
  currentIncidentId,
}: DuplicateChipProps) {
  const { data, isLoading, isError } = useDuplicateOf(duplicateOfVideoId);

  if (!duplicateOfVideoId) return null;
  if (isLoading) return null;
  if (isError || !data) return null;
  if (data.incident_id === currentIncidentId) return null;

  const label = `Duplicate of "${truncate(data.original_filename, 40)}" in ${truncate(
    data.incident_name,
    30,
  )}`;

  return (
    <Tip label={label}>
      <Link
        to={`/incidents/${data.incident_id}`}
        className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
        aria-label={label}
      >
        <Copy size={10} />
        Duplicate
      </Link>
    </Tip>
  );
}
