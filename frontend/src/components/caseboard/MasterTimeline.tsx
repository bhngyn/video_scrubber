/**
 * Master timeline for the Case Board.
 *
 * Sectioned. One section per sync group plus one final "Standalone" section.
 * Inside a section, lanes share a ruler and scale to the longest member, so
 * sync offsets are visually meaningful. Standalone lanes each render at full
 * width on their own scale — a 24-second lane and a 20-minute lane both
 * occupy the full width but with different time labels, which is the only
 * comparison that's actually useful when the videos aren't time-aligned.
 *
 * Phash moment marks brighten matching marks on other lanes when hovered;
 * clicking a mark selects the moment in the activity rail. Markers render as
 * small dots near the bottom of each lane, colored by category.
 *
 * SVG was chosen over Pixi here because the master view is macro and
 * doesn't need a 60-Hz playhead — it's read-only at rest, and we want
 * accessible focus rings + per-element titles for free.
 */
import { useMemo, useRef, useState, useLayoutEffect } from "react";
import { useNavigate } from "react-router-dom";

import type { JobRead, MarkerRead, SyncGroupRead, VideoRead } from "@/lib/types";
import type { Moment } from "@/lib/moments";
import {
  buildSections,
  projectMomentsToSection,
  secondsToPx,
  thumbStops,
  type Lane,
  type LaneMark,
  type Section,
} from "./masterTimeline.helpers";
import { useCaseBoardSelection } from "@/store/caseBoardSelection";
import { SpriteThumbnail } from "../SpriteThumbnail";
import { resolveCategory, type MarkerCategoryRead } from "@/lib/types";
import { formatTimecode } from "@/util/frames";
import { cn } from "@/lib/cn";
import { Users } from "lucide-react";

const LANE_HEIGHT = 64;
const LANE_GAP = 8;
const RULER_HEIGHT = 18;
const HEADER_WIDTH = 168;
const RIGHT_PADDING = 8;
const THUMB_WIDTH = 88;
const THUMB_HEIGHT = 50;

interface MasterTimelineProps {
  incidentId: string;
  videos: VideoRead[];
  syncGroups: SyncGroupRead[];
  jobsByVideo: Map<string, JobRead[]>;
  markers: MarkerRead[];
  moments: Moment[];
  categories: MarkerCategoryRead[] | undefined;
}

export function MasterTimeline({
  incidentId,
  videos,
  syncGroups,
  jobsByVideo,
  markers,
  moments,
  categories,
}: MasterTimelineProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [contentWidth, setContentWidth] = useState(800);

  const sections = useMemo(
    () => buildSections(videos, syncGroups, jobsByVideo),
    [videos, syncGroups, jobsByVideo],
  );

  const markersByVideo = useMemo(() => {
    const m = new Map<string, MarkerRead[]>();
    for (const x of markers) {
      const arr = m.get(x.video_id) ?? [];
      arr.push(x);
      m.set(x.video_id, arr);
    }
    return m;
  }, [markers]);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.getBoundingClientRect().width;
      setContentWidth(Math.max(200, w - HEADER_WIDTH - RIGHT_PADDING));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (sections.length === 0) {
    return (
      <div className="px-6 py-12 text-center text-prose-sm text-ink-tertiary">
        No videos in this incident yet. Drop one into the Videos panel to begin.
      </div>
    );
  }

  return (
    <div ref={wrapRef} className="w-full flex flex-col gap-5">
      {sections.map((section) => (
        <SectionView
          key={section.id}
          section={section}
          incidentId={incidentId}
          contentWidth={contentWidth}
          moments={moments}
          markersByVideo={markersByVideo}
          categories={categories}
        />
      ))}
    </div>
  );
}

function SectionView({
  section,
  incidentId,
  contentWidth,
  moments,
  markersByVideo,
  categories,
}: {
  section: Section;
  incidentId: string;
  contentWidth: number;
  moments: Moment[];
  markersByVideo: Map<string, MarkerRead[]>;
  categories: MarkerCategoryRead[] | undefined;
}) {
  const navigate = useNavigate();
  const marksByVideo = useMemo(
    () => projectMomentsToSection(moments, section),
    [moments, section],
  );
  const isSyncGroup = section.kind === "sync-group";
  const sectionDuration = isSyncGroup ? section.duration_seconds : 0;
  const syncGroupId = isSyncGroup ? section.id.slice("group:".length) : null;

  const headerInner = (
    <>
      {isSyncGroup ? (
        <Users size={11} className="text-accent shrink-0" />
      ) : null}
      <span
        className={cn(
          "text-prose-xs uppercase tracking-wider",
          isSyncGroup
            ? "text-accent group-hover:text-accent-dim"
            : "text-ink-tertiary",
        )}
      >
        {section.title}
      </span>
      <span className="text-prose-xs text-ink-tertiary font-tabular">
        · {section.lanes.length} lane{section.lanes.length === 1 ? "" : "s"}
        {isSyncGroup &&
          ` · ${formatTimecode(section.duration_seconds)} master`}
      </span>
    </>
  );

  return (
    <section className="flex flex-col gap-1.5">
      {isSyncGroup && syncGroupId ? (
        <button
          type="button"
          onClick={() =>
            navigate(`/incidents/${incidentId}/sync-groups/${syncGroupId}`)
          }
          title="Open in Sync"
          className="group flex items-baseline gap-2 px-0.5 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent rounded-sm"
        >
          {headerInner}
        </button>
      ) : (
        <header className="flex items-baseline gap-2 px-0.5">
          {headerInner}
        </header>
      )}
      {isSyncGroup && (
        <SectionRuler
          duration={sectionDuration}
          width={contentWidth}
          headerWidth={HEADER_WIDTH}
        />
      )}
      <div
        className="rounded-md border border-border bg-page/60"
        style={{ padding: "10px 0" }}
      >
        {section.lanes.map((lane, i) => (
          <LaneRow
            key={lane.video_id}
            lane={lane}
            section={section}
            isFirst={i === 0}
            incidentId={incidentId}
            contentWidth={contentWidth}
            marks={marksByVideo.get(lane.video_id) ?? []}
            markers={markersByVideo.get(lane.video_id) ?? []}
            categories={categories}
          />
        ))}
      </div>
    </section>
  );
}

function SectionRuler({
  duration,
  width,
  headerWidth,
}: {
  duration: number;
  width: number;
  headerWidth: number;
}) {
  const ticks = useMemo(() => buildTicks(duration), [duration]);
  return (
    <div
      className="relative"
      style={{
        height: RULER_HEIGHT,
        marginLeft: headerWidth,
        width,
      }}
    >
      {ticks.map((t) => {
        const x = secondsToPx(t.seconds, duration, width);
        return (
          <span
            key={t.seconds}
            className="absolute top-0 text-[10px] text-ink-tertiary font-tabular"
            style={{ left: x + 2 }}
          >
            {t.label}
          </span>
        );
      })}
      <div className="absolute inset-x-0 bottom-0 h-px bg-border/60" />
    </div>
  );
}

function LaneRow({
  lane,
  section,
  isFirst,
  incidentId,
  contentWidth,
  marks,
  markers,
  categories,
}: {
  lane: Lane;
  section: Section;
  isFirst: boolean;
  incidentId: string;
  contentWidth: number;
  marks: LaneMark[];
  markers: MarkerRead[];
  categories: MarkerCategoryRead[] | undefined;
}) {
  const navigate = useNavigate();
  const hoverMomentId = useCaseBoardSelection((s) => s.hoverMomentId);
  const selectedMomentId = useCaseBoardSelection((s) => s.selectedMomentId);

  // For sync-group lanes, the lane's pixel width is its actual duration in
  // master coordinates. For standalone lanes, it spans the full width.
  const isSyncGroup = section.kind === "sync-group";
  const sectionDuration = isSyncGroup ? section.duration_seconds : lane.duration_seconds;
  const xStart = isSyncGroup
    ? secondsToPx(lane.master_offset_seconds, sectionDuration, contentWidth)
    : 0;
  const xEnd = isSyncGroup
    ? secondsToPx(
        lane.master_offset_seconds + lane.duration_seconds,
        sectionDuration,
        contentWidth,
      )
    : contentWidth;
  const laneWidth = Math.max(2, xEnd - xStart);

  // Tile thumbs across the lane width. SpriteThumbnail caches the underlying
  // sprite image once per video; per-stop rendering is cheap.
  const stops = useMemo(
    () =>
      lane.ready
        ? thumbStops(lane.duration_seconds, 0, laneWidth, THUMB_WIDTH, lane.fps)
        : [],
    [lane.ready, lane.duration_seconds, laneWidth, lane.fps],
  );

  const onLaneClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // Translate click x to a frame in the SOURCE coordinate system (not
    // master) so deep-link `seek=` lands on the right frame in Review.
    const rect = e.currentTarget.getBoundingClientRect();
    const fraction = Math.max(
      0,
      Math.min(1, (e.clientX - rect.left) / rect.width),
    );
    const seconds = lane.duration_seconds * fraction;
    const frame = Math.floor(seconds * lane.fps);
    navigate(`/incidents/${incidentId}/videos/${lane.video_id}?seek=${frame}`);
  };

  return (
    <div
      className={cn(
        "flex items-stretch px-3 py-1.5",
        isFirst ? "" : "border-t border-border/40",
      )}
      style={{ minHeight: LANE_HEIGHT + LANE_GAP }}
    >
      <button
        type="button"
        onClick={() =>
          useCaseBoardSelection.getState().selectVideo(lane.video_id)
        }
        className={cn(
          "shrink-0 flex flex-col justify-center pr-3 text-left rounded",
          "transition-colors hover:bg-card focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        )}
        style={{ width: HEADER_WIDTH - 12 }}
        aria-label={`Inspect ${lane.filename}`}
      >
        <div
          className="text-prose-sm text-ink-primary truncate"
          title={lane.filename}
        >
          {lane.filename}
        </div>
        <div className="text-[10px] text-ink-tertiary font-tabular truncate">
          {formatTimecode(lane.duration_seconds)} · {Math.round(lane.fps)}fps
          {isSyncGroup && lane.master_offset_seconds !== 0 && (
            <span className="text-accent/70">
              {" "}· {lane.master_offset_seconds > 0 ? "+" : ""}
              {Math.round(lane.master_offset_seconds * lane.fps)}f
            </span>
          )}
        </div>
      </button>
      <div className="relative flex-1 min-w-0" style={{ height: LANE_HEIGHT }}>
        {/* Lane card */}
        <div
          onClick={onLaneClick}
          role="button"
          tabIndex={0}
          aria-label={`Open ${lane.filename} in Review`}
          className={cn(
            "absolute rounded-sm overflow-hidden cursor-pointer",
            "ring-1 ring-border bg-card",
            "transition-shadow hover:ring-accent",
            !lane.ready && "opacity-70",
          )}
          style={{
            left: xStart,
            width: laneWidth,
            top: 0,
            height: LANE_HEIGHT,
          }}
        >
          {/* Tiled thumbs across the lane */}
          {lane.ready &&
            stops.map((stop, i) => (
              <div
                key={i}
                className="absolute"
                style={{ left: stop.xPx, top: 4, width: THUMB_WIDTH, height: THUMB_HEIGHT }}
              >
                <SpriteThumbnail
                  incidentId={incidentId}
                  videoId={lane.video_id}
                  fps={lane.fps}
                  frame={stop.frame}
                  width={THUMB_WIDTH}
                />
              </div>
            ))}
          {/* Ingest fill if not ready */}
          {!lane.ready && (
            <div
              className="absolute inset-y-0 left-0 bg-status-processing/15"
              style={{ width: `${Math.max(2, lane.ingest_progress * 100)}%` }}
            />
          )}
          {/* Phash marks — small ticks just above the bottom rule */}
          <div className="absolute inset-x-0 bottom-1 h-2 pointer-events-none">
            {marks.map((mark) => {
              const ms = secondsToPx(mark.start_seconds, lane.duration_seconds, laneWidth);
              const me = secondsToPx(mark.end_seconds, lane.duration_seconds, laneWidth);
              const w = Math.max(2, me - ms);
              const isHover = hoverMomentId === mark.moment_id;
              const isSelected = selectedMomentId === mark.moment_id;
              const intensity = Math.max(0.25, mark.similarity);
              const opacity = isSelected ? 1 : isHover ? 0.85 : intensity * 0.5;
              return (
                <div
                  key={`${mark.moment_id}-${mark.start_seconds}`}
                  className="absolute top-0 h-full rounded-sm bg-accent transition-opacity duration-fast pointer-events-auto cursor-pointer"
                  style={{ left: ms, width: w, opacity }}
                  onMouseEnter={() =>
                    useCaseBoardSelection.getState().setHoverMoment(mark.moment_id)
                  }
                  onMouseLeave={() =>
                    useCaseBoardSelection.getState().setHoverMoment(null)
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    useCaseBoardSelection.getState().selectMoment(mark.moment_id);
                  }}
                  title={`Moment · ${Math.round(mark.similarity * 100)}%`}
                />
              );
            })}
          </div>
          {/* Markers — small dots along the top rule, clickable to inspect */}
          <div className="absolute inset-x-0 top-1 h-3 pointer-events-none">
            {markers.map((m) => {
              const x = secondsToPx(m.start_seconds, lane.duration_seconds, laneWidth);
              const palette = resolveCategory(m.category, categories);
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    useCaseBoardSelection.getState().selectMarker(m.id);
                  }}
                  className={cn(
                    "absolute -translate-x-1/2 w-2 h-2 rounded-full pointer-events-auto",
                    "ring-0 hover:ring-2 hover:ring-page transition-shadow",
                    "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
                  )}
                  style={{ left: x, background: palette.color }}
                  title={`${m.label || "untitled"} · ${formatTimecode(m.start_seconds)}`}
                  aria-label={`Inspect marker ${m.label || "untitled"}`}
                />
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

interface RulerTick {
  seconds: number;
  label: string;
}

const NICE: number[] = [
  0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200,
];

function buildTicks(duration: number): RulerTick[] {
  if (duration <= 0) return [];
  const target = duration / 6;
  let interval = NICE[NICE.length - 1];
  for (const n of NICE) {
    if (n >= target) {
      interval = n;
      break;
    }
  }
  const ticks: RulerTick[] = [];
  for (let t = 0; t <= duration + interval / 2; t += interval) {
    ticks.push({ seconds: t, label: formatTickLabel(t, interval) });
  }
  return ticks;
}

function formatTickLabel(seconds: number, intervalSeconds: number): string {
  if (intervalSeconds >= 60) {
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    return s === 0 ? `${m}m` : `${m}:${String(s).padStart(2, "0")}`;
  }
  if (intervalSeconds >= 1) {
    if (seconds < 60) return `${Math.round(seconds)}s`;
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }
  return `${seconds.toFixed(1)}s`;
}
