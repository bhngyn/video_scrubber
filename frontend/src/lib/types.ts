// Shapes returned by the backend. Keep in lockstep with backend/app/schemas/*.

export interface IncidentRead {
  id: string;
  name: string;
  case_number: string;
  investigator: string;
  notes: string;
  created_at: string; // ISO 8601
}

export interface IncidentSummary extends IncidentRead {
  video_count: number;
}

export interface IncidentCreate {
  name: string;
  case_number?: string;
  investigator?: string;
  notes?: string;
}

export interface IncidentUpdate {
  name?: string;
  case_number?: string;
  investigator?: string;
  notes?: string;
}

export interface VideoRead {
  id: string;
  incident_id: string;
  original_filename: string;
  original_path: string;
  original_hash: string | null;
  duplicate_of_video_id: string | null;
  fps: number | null;
  r_frame_rate: string | null;
  avg_frame_rate: string | null;
  duration_seconds: number | null;
  frame_count: number | null;
  width: number | null;
  height: number | null;
  codec: string | null;
  audio_codec: string | null;
  created_at: string;
}

/**
 * Resolved metadata for a video another video flags as a duplicate. Returned
 * by ``GET /api/videos/{id}/duplicate-of`` so the chip can render filename
 * and incident name without bloating every VideoRead in a list response.
 */
export interface DuplicateOfInfo {
  video_id: string;
  incident_id: string;
  incident_name: string;
  original_filename: string;
}

/**
 * Vision worker liveness — the most recent heartbeat row scoped to the
 * vision worker_kind. ``active`` is true when last_seen_at is within the
 * last 60s; on the Settings page this drives the green / amber dot.
 */
export interface VisionStatus {
  active: boolean;
  host: string | null;
  pid: number | null;
  device: string | null;
  encoder: string | null;
  detector: string | null;
  started_at: string | null;
  last_seen_at: string | null;
  seconds_since_seen: number | null;
}

/** One row in the workers-status response — covers docker worker, host
 * vision worker, and (when opted in) host proxy worker. The banner reads
 * these to show actionable warnings when a required worker is missing. */
export interface WorkerStatus {
  kind: string; // "docker_worker" | "host_vision_worker" | "host_proxy_worker"
  name: string;
  active: boolean;
  evidence: string;
  missing_help: string;
  required_for: string[];
  host: string | null;
  device: string | null;
  encoder: string | null;
  last_seen_at: string | null;
  seconds_since_seen: number | null;
  optional: boolean;
}

export interface WorkersStatus {
  workers: WorkerStatus[];
  any_required_inactive: boolean;
}

/**
 * Per-job-kind backfill progress for the persistent banner.
 * ``eligible`` is gated on the kind's prerequisite (vision needs proxy=ready),
 * so it's the right denominator for "X of Y videos done".
 */
export interface BackfillKindStatus {
  kind: JobKind;
  eligible: number;
  completed: number;
  processing: number;
  pending: number;
  failed: number;
  eta_seconds: number | null;
}

export interface BackfillStatus {
  kinds: BackfillKindStatus[];
  checked_at: string;
}

/**
 * Cosine-similarity match from the visual-search service. ``similarity`` is
 * raw [-1, 1] for L2-normalized embeddings; UI renders this as 0..100% in a
 * pill so investigators don't have to think about cosine distance.
 */
export interface VisualSearchHit {
  incident_id: string;
  incident_name: string;
  video_id: string;
  original_filename: string;
  frame_number: number;
  seconds: number;
  similarity: number;
  /** "frame" = whole-frame embedding match; "detection" = bounded box match. */
  kind: "frame" | "detection";
  class_name?: string | null;
  detection_id?: number | null;
  bbox_x?: number | null;
  bbox_y?: number | null;
  bbox_w?: number | null;
  bbox_h?: number | null;
}

export interface VisualSearchResults {
  threshold: number;
  total_embeddings_scanned: number;
  elapsed_ms: number;
  encoder: string;
  hits: VisualSearchHit[];
}

// ---------------------------------------------------------------------------
// Identities (People & Things)
// ---------------------------------------------------------------------------

export interface IdentityRead {
  id: string;
  incident_id: string;
  label: string;
  kind: string;
  notes: string;
  color: string;
  locked: boolean;
  created_at: string;
  updated_at: string;
  member_count: number;
  representative_detection_id: number | null;
}

export interface IdentityMemberRead {
  id: number;
  identity_id: string;
  detection_id: number;
  source: string;
  confidence: number;
  created_at: string;
}

export interface IdentityWithMembers {
  identity: IdentityRead;
  members: IdentityMemberRead[];
  exclusions: number[];
}

export interface ClusterMember {
  detection_id: number;
  video_id: string;
  frame_number: number;
  seconds: number;
  class_name: string;
  confidence: number;
  bbox_x: number;
  bbox_y: number;
  bbox_w: number;
  bbox_h: number;
  similarity_to_centroid: number;
}

export interface AutoCluster {
  representative_detection_id: number;
  class_name: string;
  members: ClusterMember[];
  hard_case: boolean;
}

export interface AutoClusters {
  incident_id: string;
  threshold: number;
  encoder: string;
  total_detections: number;
  clusters: AutoCluster[];
  singletons: ClusterMember[];
}

export interface DetectionAtFrame {
  detection_id: number;
  frame_number: number;
  seconds: number;
  class_name: string;
  confidence: number;
  bbox_x: number;
  bbox_y: number;
  bbox_w: number;
  bbox_h: number;
  identity_id: string | null;
  identity_label: string | null;
  identity_color: string | null;
}

export interface DetectionsAtFrame {
  video_id: string;
  frame_number: number;
  detections: DetectionAtFrame[];
}

export interface DetectionSummaryEntry {
  class_name: string;
  count: number;
  video_count: number;
}

export interface DetectionSummary {
  incident_id: string;
  encoder: string | null;
  total_detections: number;
  by_class: DetectionSummaryEntry[];
}

/** Audio-cross-correlation sync candidate between two videos in an incident. */
export interface AudioSyncCandidate {
  video_a_id: string;
  video_b_id: string;
  offset_seconds: number;
  offset_frames: number;
  confidence: number;
}

export interface AudioSyncCandidates {
  incident_id: string;
  threshold: number;
  elapsed_ms: number;
  videos_with_waveform: number;
  candidates: AudioSyncCandidate[];
}

export type JobStatus = "pending" | "processing" | "ready" | "failed";

export type JobKind =
  | "hash"
  | "probe"
  | "proxy"
  | "waveform_1s"
  | "waveform_100ms"
  | "waveform_10ms"
  | "thumbs_1s"
  | "thumbs_5f"
  | "motion"
  | "phash"
  | "vision";

export interface JobRead {
  id: number;
  video_id: string;
  kind: JobKind;
  status: JobStatus;
  progress: number;
  /** Human-readable stage label set by the worker (e.g. "encoding", "hashing"). */
  stage?: string | null;
  /** Fine-grained substage detail (e.g. "1:23 / 4:56" or "312/600 frames"). */
  progress_detail?: string | null;
  /** Estimated seconds remaining for in-flight jobs. SSE-only field. */
  eta_seconds?: number | null;
  error: string | null;
  attempts: number;
  worker_id: string | null;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

/**
 * Payload of the `/api/jobs/stream` global queue summary stream and its
 * one-shot `/api/jobs/summary` sibling. Powers the global queue badge in
 * the app header.
 */
export interface JobsSummary {
  counts: Record<JobStatus, number>;
  top_running: Array<{
    id: number;
    kind: JobKind;
    progress: number;
    stage: string | null;
    progress_detail: string | null;
    eta_seconds: number | null;
    video_id: string;
    original_filename: string;
    incident_id: string;
    incident_name: string;
  }>;
}

export interface TestVideoEntry {
  relative_path: string;
  name: string;
  size_bytes: number;
  mtime: number;
}

// /api/_diag/storage — drives the proxy-nuke button label in /settings.
export interface ProxyStorageStats {
  videos: number;
  proxies_present: number;
  proxy_bytes_total: number;
}

export interface ProxyNukeResult {
  ok: boolean;
  files_removed: number;
  bytes_reclaimed: number;
  jobs_dropped: number;
}

// /api/_diag/proxy-data-root — Settings → Storage → "Change location" flow.
// Lets the investigator pick an external drive for proxy storage without
// touching .env / docker by hand. The bind-mount means the new value only
// takes effect after `docker compose up -d`; mount.mount_appears_healthy
// flips true once the user has actually restarted with the drive plugged in.
export interface ProxyMountHealth {
  mount_appears_healthy: boolean;
  exists: boolean;
  writable: boolean;
  free_bytes?: number;
  total_bytes?: number;
  error?: string;
  disk_usage_error?: string;
}

export interface ProxyDataRootInfo {
  configured_path: string | null;
  env_file_present: boolean;
  effective_path_in_container: string;
  mount: ProxyMountHealth;
  host_data_root: string | null;
}

export interface ProxyDataRootUpdateResult {
  ok: boolean;
  configured_path: string | null;
  restart_required: boolean;
  restart_command: string;
}

// All job kinds in display order — used by the ingest progress strip.
export const JOB_KINDS_DISPLAY_ORDER: JobKind[] = [
  "hash",
  "probe",
  "proxy",
  "waveform_1s",
  "thumbs_1s",
  "waveform_100ms",
  "waveform_10ms",
  "thumbs_5f",
  "motion",
  "phash",
  "vision",
];

export const JOB_KIND_LABELS: Record<JobKind, string> = {
  hash: "Hash",
  probe: "Probe",
  proxy: "Proxy",
  waveform_1s: "Waveform 1s",
  waveform_100ms: "Waveform 100ms",
  waveform_10ms: "Waveform 10ms",
  thumbs_1s: "Thumbs 1s",
  thumbs_5f: "Thumbs 5f",
  motion: "Motion",
  phash: "Scene hash",
  vision: "Vision",
};

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

export type MarkerKind = "point" | "segment";

export interface MarkerRead {
  id: string;
  video_id: string;
  kind: MarkerKind;
  start_frame: number;
  start_seconds: number;
  end_frame: number | null;
  end_seconds: number | null;
  label: string;
  description: string;
  category: string;
  color: string;
  created_at: string;
  created_by: string;
}

export interface MarkerCreate {
  kind: MarkerKind;
  start_frame: number;
  start_seconds: number;
  end_frame?: number | null;
  end_seconds?: number | null;
  label?: string;
  description?: string;
  category?: string;
  color?: string;
  created_by?: string;
}

export interface MarkerUpdate {
  start_frame?: number;
  start_seconds?: number;
  end_frame?: number | null;
  end_seconds?: number | null;
  label?: string;
  description?: string;
  category?: string;
  color?: string;
}

/** Fixed 8-slot palette per the plan. Hardcoded — no admin UI in MVP. */
export interface MarkerPaletteEntry {
  category: string;
  color: string;
  label: string;
}

export const MARKER_PALETTE: readonly MarkerPaletteEntry[] = [
  { category: "red", color: "#e5484d", label: "Red" },
  { category: "orange", color: "#f76b15", label: "Orange" },
  { category: "amber", color: "#ffb224", label: "Amber" },
  { category: "green", color: "#46a758", label: "Green" },
  { category: "cyan", color: "#4cc9f0", label: "Cyan" },
  { category: "blue", color: "#3e63dd", label: "Blue" },
  { category: "violet", color: "#8e4ec6", label: "Violet" },
  { category: "pink", color: "#e93d82", label: "Pink" },
] as const;

export const DEFAULT_MARKER_CATEGORY = "amber";
export const DEFAULT_MARKER_COLOR = "#ffb224";

export function paletteEntryFor(category: string): MarkerPaletteEntry {
  return MARKER_PALETTE.find((e) => e.category === category) ?? MARKER_PALETTE[2];
}

// ---------------------------------------------------------------------------
// Marker categories (server-persisted registry, replaces hardcoded palette
// for live UI consumers).
// ---------------------------------------------------------------------------

export interface MarkerCategoryRead {
  id: string;
  slug: string;
  label: string;
  color: string;
  icon: string | null;
  sort_order: number;
  created_at: string;
}

export interface MarkerCategoryCreate {
  label: string;
  color: string;
  icon?: string | null;
  sort_order?: number;
}

export interface MarkerCategoryUpdate {
  label?: string;
  color?: string;
  icon?: string | null;
  sort_order?: number;
}

export interface ResolvedCategory {
  slug: string;
  label: string;
  color: string;
  icon: string | null;
}

/** Resolve a marker's stored category slug against the live registry.
 *  Falls back to the hardcoded palette when the registry hasn't loaded yet
 *  or the slug refers to a deleted/unknown category. */
export function resolveCategory(
  slug: string,
  categories: MarkerCategoryRead[] | undefined
): ResolvedCategory {
  if (categories) {
    const hit = categories.find((c) => c.slug === slug);
    if (hit) {
      return {
        slug: hit.slug,
        label: hit.label,
        color: hit.color,
        icon: hit.icon ?? null,
      };
    }
  }
  const fallback = paletteEntryFor(slug);
  return {
    slug: fallback.category,
    label: fallback.label,
    color: fallback.color,
    icon: null,
  };
}

// ---------------------------------------------------------------------------
// Sync groups
// ---------------------------------------------------------------------------

export interface SyncMemberRead {
  id: string;
  sync_group_id: string;
  video_id: string;
  offset_frames: number;
}

export interface SyncGroupRead {
  id: string;
  incident_id: string;
  name: string;
  created_at: string;
  members: SyncMemberRead[];
}

export interface SyncMemberInput {
  video_id: string;
  offset_frames: number;
}

export interface SyncGroupCreate {
  name?: string;
  members: SyncMemberInput[];
}

// ---------------------------------------------------------------------------
// Assemblies
// ---------------------------------------------------------------------------

export interface AssemblySegmentRead {
  id: string;
  assembly_id: string;
  video_id: string;
  source_in_frame: number;
  source_out_frame: number;
  track_index: number;
  sequence_start_frame: number;
  label: string;
  created_at: string;
}

export interface AssemblyRead {
  id: string;
  incident_id: string;
  name: string;
  frame_rate: number;
  ntsc: boolean;
  created_at: string;
  segments: AssemblySegmentRead[];
}

export interface AssemblyCreate {
  name?: string;
  frame_rate?: number;
  ntsc?: boolean;
}

export interface AssemblyUpdate {
  name?: string;
  frame_rate?: number;
  ntsc?: boolean;
}

export interface AssemblySegmentCreate {
  video_id: string;
  source_in_frame: number;
  source_out_frame: number;
  track_index: number;
  sequence_start_frame: number;
  label?: string;
}

export interface AssemblySegmentFromMarker {
  marker_id: string;
  track_index: number;
  sequence_start_frame: number;
  label?: string;
}

export interface AssemblySegmentUpdate {
  source_in_frame?: number;
  source_out_frame?: number;
  track_index?: number;
  sequence_start_frame?: number;
  label?: string;
}

// ---------------------------------------------------------------------------
// Cross-video scene-match suggestions (DINOv2 cosine similarity)
// ---------------------------------------------------------------------------

/** One band of similarity between two clips, with (collapsed) frame ranges
 *  on each side. ``similarity`` is cosine similarity over DINOv2 frame
 *  embeddings — 0..1, higher = stronger. 1.0 = identical frames. */
export interface SceneMatchPair {
  a_start_frame: number;
  a_start_seconds: number;
  a_end_frame: number;
  a_end_seconds: number;
  b_start_frame: number;
  b_start_seconds: number;
  b_end_frame: number;
  b_end_seconds: number;
  similarity: number;
}

export interface SceneMatchGroup {
  video_a_id: string;
  video_b_id: string;
  pairs: SceneMatchPair[];
}

/** One ranked hit from cross-incident phash reverse search.
 *  Mirrors backend/app/schemas/phash_search.py::PhashSearchHit. */
export interface PhashSearchHit {
  incident_id: string;
  incident_name: string;
  video_id: string;
  original_filename: string;
  frame_number: number;
  seconds: number;
  distance: number;
}

export interface PhashSearchResults {
  threshold: number;
  total_hashes_scanned: number;
  elapsed_ms: number;
  hits: PhashSearchHit[];
}

export interface IncidentSceneMatches {
  incident_id: string;
  threshold: number;
  total_pairs: number;
  groups: SceneMatchGroup[];
}

export interface DuplicateGroup {
  original_hash: string;
  videos: VideoRead[];
}

export interface IncidentDuplicates {
  incident_id: string;
  groups: DuplicateGroup[];
}

// ---------------------------------------------------------------------------
// Repeated segments (within & across clips, pHash Hamming)
// ---------------------------------------------------------------------------

/** One contiguous band of repeated content. ``a_*`` is the earlier
 *  occurrence, ``b_*`` the later one. For self-repeats both ranges live
 *  on the same video. ``distance`` is the strongest (lowest) Hamming
 *  distance over all contributing per-sample pairs in the band:
 *  0 = byte-identical 64-bit pHash, up to 64. */
export interface RepeatedSegmentBand {
  a_start_frame: number;
  a_start_seconds: number;
  a_end_frame: number;
  a_end_seconds: number;
  b_start_frame: number;
  b_start_seconds: number;
  b_end_frame: number;
  b_end_seconds: number;
  distance: number;
}

export interface RepeatedSegmentGroup {
  video_a_id: string;
  /** Equal to ``video_a_id`` when ``is_self`` is true. */
  video_b_id: string;
  is_self: boolean;
  bands: RepeatedSegmentBand[];
}

export interface IncidentRepeatedSegments {
  incident_id: string;
  threshold: number;
  min_segment_seconds: number;
  total_bands: number;
  groups: RepeatedSegmentGroup[];
}
