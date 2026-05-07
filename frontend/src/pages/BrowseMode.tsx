/**
 * Browse mode — the home of an incident in v3.
 *
 * Same content surface that used to live on CaseBoard (Timeline / Scenes /
 * Markers tabs + activity rail), but the chrome (incident header, mode
 * strip, threshold chip, multi-angle dock, delete) is now provided by
 * `WorkspaceLayout`. This component only owns the body.
 *
 * The "Suggested matching scene" banner that v1 promoted out of the rail
 * still lives here — above the tab strip — so it's the first thing the
 * investigator sees when they land in Browse.
 */
import { useMemo } from "react";
import { useOutletContext } from "react-router-dom";
import { Clock, MapPin, Repeat, Sparkles, Users } from "lucide-react";

import { MasterTimeline } from "@/components/caseboard/MasterTimeline";
import { MomentsList } from "@/components/caseboard/MomentsList";
import { AllMarkersTable } from "@/components/caseboard/AllMarkersTable";
import { MarkerInspector } from "@/components/caseboard/MarkerInspector";
import { MomentInspector } from "@/components/caseboard/MomentInspector";
import { VideoInspector } from "@/components/caseboard/VideoInspector";
import { RailAtRest } from "@/components/caseboard/RailAtRest";
import { RepeatsPanel, parseRepeatBandId } from "@/components/caseboard/RepeatsPanel";
import { RepeatBandInspector } from "@/components/caseboard/RepeatBandInspector";
import { SuggestedSyncCard } from "@/components/caseboard/SuggestedSyncCard";
import { TypesTab } from "@/components/caseboard/TypesTab";
import {
  useAssemblies,
  useIdentities,
  useIncidentAllMarkers,
  useIncidentRepeats,
  useIncidentSceneMatches,
  useIncidentVideos,
  useJobsByVideo,
  useMarkerCategories,
  useSyncGroups,
} from "@/lib/queries";
import { computeMoments, type Moment } from "@/lib/moments";
import {
  useCaseBoardSelection,
  type CaseBoardTab,
} from "@/store/caseBoardSelection";
import type { WorkspaceContext } from "@/components/workspace/WorkspaceLayout";
import { cn } from "@/lib/cn";

export default function BrowseMode() {
  const { incident } = useOutletContext<WorkspaceContext>();
  const id = incident.id;

  const tab = useCaseBoardSelection((s) => s.tab);
  const setTab = useCaseBoardSelection((s) => s.setTab);
  const selectedMomentId = useCaseBoardSelection((s) => s.selectedMomentId);
  const selectedMarkerId = useCaseBoardSelection((s) => s.selectedMarkerId);
  const selectedVideoId = useCaseBoardSelection((s) => s.selectedVideoId);
  const selectedRepeatBandId = useCaseBoardSelection(
    (s) => s.selectedRepeatBandId,
  );
  const threshold = useCaseBoardSelection((s) => s.threshold);
  const repeatsHamming = useCaseBoardSelection(
    (s) => s.repeatsHammingThreshold,
  );
  const repeatsMinSegment = useCaseBoardSelection(
    (s) => s.repeatsMinSegmentSeconds,
  );

  const { data: videos = [] } = useIncidentVideos(id);
  const { data: markers = [] } = useIncidentAllMarkers(id);
  const { data: assemblies = [] } = useAssemblies(id);
  const { data: syncGroups = [] } = useSyncGroups(id);
  const { data: categories } = useMarkerCategories();
  const { data: scene } = useIncidentSceneMatches(id, threshold);
  const { data: repeats } = useIncidentRepeats(
    id,
    repeatsHamming,
    repeatsMinSegment,
  );
  const { data: identities = [] } = useIdentities(id);
  const identitiesCount = identities.length;

  const moments = useMemo<Moment[]>(
    () => (scene ? computeMoments(scene) : []),
    [scene],
  );

  const videoIds = useMemo(() => videos.map((v) => v.id), [videos]);
  const jobsByVideo = useJobsByVideo(videoIds);

  const selectedMoment = useMemo<Moment | null>(
    () => moments.find((m) => m.id === selectedMomentId) ?? null,
    [moments, selectedMomentId],
  );
  const selectedMarker = useMemo(
    () => markers.find((m) => m.id === selectedMarkerId) ?? null,
    [markers, selectedMarkerId],
  );
  const selectedRepeat = useMemo(() => {
    if (!selectedRepeatBandId || !repeats) return null;
    const parsed = parseRepeatBandId(selectedRepeatBandId);
    if (!parsed) return null;
    const group = repeats.groups[parsed.groupIndex];
    if (!group) return null;
    const band = group.bands[parsed.bandIndex];
    if (!band) return null;
    return { group, band };
  }, [selectedRepeatBandId, repeats]);

  const counts = {
    videos: videos.length,
    markers: markers.length,
    scenes: moments.length,
    repeats: repeats?.groups.length ?? 0,
    assemblies: assemblies.length,
    types: identitiesCount,
  };

  return (
    <div className="flex-1 grid grid-cols-[1fr_360px] gap-6 px-6 py-5 min-h-0">
      {/* Left column: suggestion banner + tabs + tab body */}
      <div className="flex flex-col min-w-0 min-h-0">
        <SuggestedSyncCard incidentId={id} />

        <Tabs value={tab} onChange={setTab} counts={counts} />

        <div className="mt-2 flex-1 min-h-0 overflow-hidden rounded-md border border-border bg-page">
          {tab === "timeline" && (
            <div className="h-full overflow-y-auto p-3">
              <MasterTimeline
                incidentId={id}
                videos={videos}
                syncGroups={syncGroups}
                jobsByVideo={jobsByVideo}
                markers={markers}
                moments={moments}
                categories={categories}
              />
            </div>
          )}
          {tab === "scenes" && <MomentsList incidentId={id} />}
          {tab === "repeats" && <RepeatsPanel incidentId={id} />}
          {tab === "markers" && <AllMarkersTable incidentId={id} />}
          {tab === "types" && (
            <div className="h-full flex">
              <TypesTab incidentId={id} />
            </div>
          )}
        </div>
      </div>

      {/* Right column: activity rail */}
      <aside className="flex flex-col min-h-0">
        <div className="flex-1 overflow-y-auto pr-1">
          {selectedMoment ? (
            <MomentInspector incidentId={id} moment={selectedMoment} />
          ) : selectedMarker ? (
            <MarkerInspector
              key={selectedMarker.id}
              incidentId={id}
              marker={selectedMarker}
            />
          ) : selectedRepeat ? (
            <RepeatBandInspector
              key={selectedRepeatBandId ?? ""}
              incidentId={id}
              group={selectedRepeat.group}
              band={selectedRepeat.band}
            />
          ) : selectedVideoId ? (
            <VideoInspector incidentId={id} videoId={selectedVideoId} />
          ) : (
            <RailAtRest incidentId={id} jobsByVideo={jobsByVideo} />
          )}
        </div>
      </aside>
    </div>
  );
}

interface CountsShape {
  videos: number;
  markers: number;
  scenes: number;
  repeats: number;
  assemblies: number;
  types: number;
}

function Tabs({
  value,
  onChange,
  counts,
}: {
  value: CaseBoardTab;
  onChange: (t: CaseBoardTab) => void;
  counts: CountsShape;
}) {
  const items: Array<{
    key: CaseBoardTab;
    label: string;
    count: number;
    Icon: typeof Clock;
  }> = [
    { key: "timeline", label: "Timeline", count: counts.videos, Icon: Clock },
    { key: "scenes", label: "Scenes", count: counts.scenes, Icon: Sparkles },
    { key: "repeats", label: "Repeats", count: counts.repeats, Icon: Repeat },
    { key: "markers", label: "Markers", count: counts.markers, Icon: MapPin },
    { key: "types", label: "Types", count: counts.types, Icon: Users },
  ];
  return (
    <div className="flex items-center gap-1 border-b border-border" role="tablist">
      {items.map((it) => {
        const active = value === it.key;
        return (
          <button
            key={it.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(it.key)}
            className={cn(
              "inline-flex items-center gap-2 px-3 h-9 -mb-px border-b-2 transition-colors",
              "text-prose-sm",
              active
                ? "border-accent text-ink-primary"
                : "border-transparent text-ink-secondary hover:text-ink-primary",
            )}
          >
            <it.Icon size={12} />
            <span>{it.label}</span>
            <span
              className={cn(
                "font-tabular text-prose-xs",
                active ? "text-ink-secondary" : "text-ink-tertiary",
              )}
            >
              {it.count}
            </span>
          </button>
        );
      })}
    </div>
  );
}
