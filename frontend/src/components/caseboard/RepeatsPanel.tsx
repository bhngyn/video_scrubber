/**
 * Browse-mode "Repeats" tab.
 *
 * Surfaces repeated segments — sub-ranges of one video that recur later in
 * the same video (livestream loops, recurring intros) or sub-ranges shared
 * between two videos in the incident (compilation reuse). Backed by pHash
 * Hamming over ``video_phashes`` rows, not the DINOv2 path that drives
 * Scenes — the use case here is *literally repeated content*, where
 * pHash's strict pixel-identity bias gives fewer false positives than
 * viewpoint-invariant DINOv2.
 *
 * Sliders live inside the panel rather than on the global ThresholdChip:
 * the Hamming axis is integer-scale (0–32) and the meaning is panel-local
 * — investigators tuning repeats shouldn't disturb the cosine slider that
 * drives Scenes / Mark / Compose.
 */
import { useMemo } from "react";
import { Repeat, ArrowRight } from "lucide-react";

import {
  useIncidentRepeats,
  useIncidentVideos,
} from "@/lib/queries";
import {
  useCaseBoardSelection,
  MIN_REPEATS_HAMMING,
  MAX_REPEATS_HAMMING,
  MIN_REPEATS_MIN_SEGMENT_S,
  MAX_REPEATS_MIN_SEGMENT_S,
} from "@/store/caseBoardSelection";
import { SpriteThumbnail } from "../SpriteThumbnail";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";
import type {
  RepeatedSegmentBand,
  RepeatedSegmentGroup,
  VideoRead,
} from "@/lib/types";

interface RepeatsPanelProps {
  incidentId: string;
}

/** Encodes a (groupIndex, bandIndex) into the store's ``selectedRepeatBandId``.
 *  Bands don't carry server-side IDs, so a stable client-side key keeps the
 *  inspector wired without inventing a database column. */
export function repeatBandId(groupIndex: number, bandIndex: number): string {
  return `${groupIndex}:${bandIndex}`;
}

export function parseRepeatBandId(
  id: string,
): { groupIndex: number; bandIndex: number } | null {
  const parts = id.split(":");
  if (parts.length !== 2) return null;
  const g = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isFinite(g) || !Number.isFinite(b)) return null;
  return { groupIndex: g, bandIndex: b };
}

export function RepeatsPanel({ incidentId }: RepeatsPanelProps) {
  const threshold = useCaseBoardSelection((s) => s.repeatsHammingThreshold);
  const setThreshold = useCaseBoardSelection(
    (s) => s.setRepeatsHammingThreshold,
  );
  const minSegment = useCaseBoardSelection((s) => s.repeatsMinSegmentSeconds);
  const setMinSegment = useCaseBoardSelection(
    (s) => s.setRepeatsMinSegmentSeconds,
  );
  const selectedBandId = useCaseBoardSelection((s) => s.selectedRepeatBandId);
  const selectBand = useCaseBoardSelection((s) => s.selectRepeatBand);

  const { data: repeats, isLoading } = useIncidentRepeats(
    incidentId,
    threshold,
    minSegment,
  );
  const { data: videos = [] } = useIncidentVideos(incidentId);

  const videoById = useMemo(() => {
    const m = new Map<string, VideoRead>();
    for (const v of videos) m.set(v.id, v);
    return m;
  }, [videos]);

  const groups = repeats?.groups ?? [];

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 border-b border-border space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div className="text-prose-base text-ink-primary inline-flex items-center gap-2">
            <Repeat size={14} className="text-accent" />
            <span>
              {repeats?.total_bands ?? 0} repeated segment
              {(repeats?.total_bands ?? 0) === 1 ? "" : "s"}
            </span>
            {groups.length > 0 && (
              <span className="text-ink-tertiary text-prose-xs">
                · {groups.length} group{groups.length === 1 ? "" : "s"}
              </span>
            )}
          </div>
        </div>
        <div className="text-prose-xs text-ink-tertiary">
          Detects when a segment recurs within one video (livestream loop)
          or across two videos (compilation reuse). pHash Hamming —
          identical pixels, not "looks similar". Tighten Hamming for
          stricter matches; raise the minimum length to drop short noise.
        </div>
        <div className="flex items-center gap-4">
          <SliderControl
            label="Hamming"
            value={threshold}
            min={MIN_REPEATS_HAMMING}
            max={MAX_REPEATS_HAMMING}
            step={1}
            onChange={setThreshold}
            valueLabel={`≤ ${threshold}`}
          />
          <SliderControl
            label="Min length"
            value={minSegment}
            min={MIN_REPEATS_MIN_SEGMENT_S}
            max={MAX_REPEATS_MIN_SEGMENT_S}
            step={1}
            onChange={setMinSegment}
            valueLabel={`${minSegment}s`}
          />
        </div>
      </div>

      {groups.length === 0 && (
        <div className="px-6 py-12 text-center text-prose-sm text-ink-tertiary">
          {isLoading
            ? "Searching for repeats…"
            : repeats
            ? "No repeats at these settings. Try loosening Hamming or lowering the minimum length."
            : "Waiting for the pHash job to complete on each video."}
        </div>
      )}

      <ul className="flex-1 overflow-y-auto">
        {groups.map((group, groupIdx) => (
          <li key={`${group.video_a_id}:${group.video_b_id}:${groupIdx}`}>
            <GroupHeader group={group} videoById={videoById} />
            <ul>
              {group.bands.map((band, bandIdx) => {
                const id = repeatBandId(groupIdx, bandIdx);
                const isSelected = id === selectedBandId;
                return (
                  <li key={id}>
                    <button
                      type="button"
                      onClick={() => selectBand(id)}
                      className={cn(
                        "w-full text-left flex items-center gap-3 px-4 py-3 transition-colors",
                        "border-b border-border",
                        isSelected ? "bg-card" : "hover:bg-card/40",
                      )}
                    >
                      <BandThumbs
                        incidentId={incidentId}
                        group={group}
                        band={band}
                        videoById={videoById}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-prose-sm text-ink-primary font-tabular">
                          {formatTimecode(band.a_start_seconds)}
                          {" → "}
                          {formatTimecode(band.b_start_seconds)}
                        </div>
                        <div className="text-prose-xs text-ink-tertiary mt-0.5">
                          {bandLabel(band)}
                        </div>
                      </div>
                      <DistancePip distance={band.distance} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function GroupHeader({
  group,
  videoById,
}: {
  group: RepeatedSegmentGroup;
  videoById: Map<string, VideoRead>;
}) {
  const a = videoById.get(group.video_a_id);
  const b = videoById.get(group.video_b_id);
  if (group.is_self) {
    return (
      <div className="px-4 py-2 bg-page/60 text-prose-xs uppercase tracking-wider text-ink-tertiary inline-flex items-center gap-2 w-full">
        <span className="rounded-full bg-accent/15 text-accent px-2 py-0.5 text-[10px] font-medium tracking-wide">
          Loops within
        </span>
        <span className="truncate text-ink-secondary normal-case tracking-normal">
          {a?.original_filename ?? group.video_a_id}
        </span>
        <span className="ml-auto text-ink-tertiary normal-case tracking-normal font-tabular">
          {group.bands.length} band{group.bands.length === 1 ? "" : "s"}
        </span>
      </div>
    );
  }
  return (
    <div className="px-4 py-2 bg-page/60 text-prose-xs text-ink-tertiary inline-flex items-center gap-2 w-full uppercase tracking-wider">
      <span className="rounded-full bg-card text-ink-secondary px-2 py-0.5 text-[10px] font-medium tracking-wide">
        Across clips
      </span>
      <span className="truncate text-ink-secondary normal-case tracking-normal">
        {a?.original_filename ?? group.video_a_id}
      </span>
      <ArrowRight size={10} />
      <span className="truncate text-ink-secondary normal-case tracking-normal">
        {b?.original_filename ?? group.video_b_id}
      </span>
      <span className="ml-auto normal-case tracking-normal font-tabular">
        {group.bands.length} band{group.bands.length === 1 ? "" : "s"}
      </span>
    </div>
  );
}

function BandThumbs({
  incidentId,
  group,
  band,
  videoById,
}: {
  incidentId: string;
  group: RepeatedSegmentGroup;
  band: RepeatedSegmentBand;
  videoById: Map<string, VideoRead>;
}) {
  const a = videoById.get(group.video_a_id);
  const b = videoById.get(group.video_b_id);
  return (
    <div className="flex items-center gap-1 shrink-0">
      <SpriteThumbnail
        incidentId={incidentId}
        videoId={group.video_a_id}
        fps={a?.fps ?? 30}
        frame={band.a_start_frame}
        width={56}
        className="ring-1 ring-border"
      />
      <ArrowRight size={10} className="text-ink-tertiary" />
      <SpriteThumbnail
        incidentId={incidentId}
        videoId={group.video_b_id}
        fps={b?.fps ?? 30}
        frame={band.b_start_frame}
        width={56}
        className="ring-1 ring-border"
      />
    </div>
  );
}

function bandLabel(band: RepeatedSegmentBand): string {
  const aDur = band.a_end_seconds - band.a_start_seconds;
  const bDur = band.b_end_seconds - band.b_start_seconds;
  const dur = Math.min(aDur, bDur);
  const lbl =
    dur < 60
      ? `${dur.toFixed(1)}s`
      : `${Math.floor(dur / 60)}:${String(Math.round(dur % 60)).padStart(2, "0")}`;
  return `${lbl} · Hamming ${band.distance}`;
}

/** Visual cue for repeat strength. 0–4 = solid (literal repeat),
 *  5–8 = mid (likely re-encode), 9+ = hollow (looser match).
 *  Mirrors the ConfidencePip used on the Scenes side. */
function DistancePip({
  distance,
  className,
}: {
  distance: number;
  className?: string;
}) {
  const tight = distance <= 4;
  const mid = distance <= 8;
  return (
    <span
      className={cn(
        "shrink-0 block w-2 h-2 rounded-full border",
        tight && "bg-accent border-accent",
        !tight && mid && "bg-accent/40 border-accent/70",
        !tight && !mid && "bg-transparent border-ink-tertiary",
        className,
      )}
      title={`Hamming distance ${distance}`}
    />
  );
}

function SliderControl({
  label,
  value,
  min,
  max,
  step,
  onChange,
  valueLabel,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (n: number) => void;
  valueLabel: string;
}) {
  return (
    <label className="flex items-center gap-2 text-prose-xs text-ink-secondary flex-1 min-w-0">
      <span className="shrink-0">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="flex-1 min-w-0 accent-accent"
      />
      <span className="shrink-0 font-tabular text-ink-tertiary tabular-nums w-12 text-right">
        {valueLabel}
      </span>
    </label>
  );
}
