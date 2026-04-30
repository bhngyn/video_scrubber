/**
 * Moments — the central UI primitive for the Case Board.
 *
 * The backend returns pairwise scene-match bands (video A frames ↔ video B
 * frames, with a cosine ``similarity`` per band). A "moment" is the
 * transitive closure of those bands across every video: an event in the
 * world witnessed from N angles, however the API serialises the data.
 *
 * Two scene-match bands belong to the same moment when:
 *   - They share a video, AND
 *   - Their frame ranges overlap (or touch within `MERGE_GAP_FRAMES`).
 *
 * Example. The API returns:
 *   (V1[100..120], V2[80..100], similarity 0.92)
 *   (V1[110..130], V3[200..220], similarity 0.88)
 *   (V2[600..620], V4[10..30],   similarity 0.90)
 *
 * Moment 1 has witnesses V1[100..130], V2[80..100], V3[200..220].
 * Moment 2 has witnesses V2[600..620], V4[10..30].
 *
 * The output is sorted by witness count (more cameras first), then by mean
 * similarity (higher / more confident first). Each witness's frame range is
 * the union of every band that contributed to it.
 */
import type { IncidentSceneMatches, VideoRead } from "./types";

/** Two bands closer than this are merged when they belong to the same video.
 *  Tuned for thumbs_1s sampling (~1 frame at 30 fps); larger values smear
 *  unrelated events together, smaller values fragment a single moment into
 *  several entries. */
export const MERGE_GAP_FRAMES = 30;

export interface MomentWitness {
  video_id: string;
  start_frame: number;
  end_frame: number;
  start_seconds: number;
  end_seconds: number;
  /** Mean cosine similarity of bands that contributed to this witness, higher = more confident. */
  mean_similarity: number;
  /** How many of the moment's bands referenced this video (proxy for "how strong is this witness"). */
  band_count: number;
}

export interface Moment {
  /** Stable id derived from witness videos + representative frame. Same input → same id. */
  id: string;
  witnesses: MomentWitness[];
  witness_count: number;
  band_count: number;
  /** Mean cosine similarity across every band in the moment. Higher = stronger match. */
  mean_similarity: number;
  /** Length in frames of the longest witness — useful for "is this just a flash, or an extended scene?" */
  longest_witness_frames: number;
  /** First (smallest) start_seconds across all witnesses — used as a sort tie-breaker and as the
   *  representative timecode in lists. */
  representative_seconds: number;
}

/** The opaque per-band record stored inside the union-find. Internal. */
interface Band {
  video_id: string;
  start_frame: number;
  end_frame: number;
  start_seconds: number;
  end_seconds: number;
  similarity: number;
  /** Pair id; bands from the same SceneMatchPair share this id and start unioned. */
  pair_id: number;
}

/** Compute moments from the raw scene-match API payload.
 *
 *  The implementation:
 *   1. Flatten every pair into two bands (one per video) tagged with a pair id.
 *   2. Union by pair id (the two sides of every pair witness the same moment).
 *   3. Group bands by video and union any pair of bands that overlap or touch within
 *      `MERGE_GAP_FRAMES`. This is what makes the closure transitive across pairs.
 *   4. Walk the resulting union-find, collapse each component into a Moment.
 */
export function computeMoments(payload: IncidentSceneMatches): Moment[] {
  const bands: Band[] = [];
  let nextPairId = 0;
  for (const group of payload.groups) {
    for (const pair of group.pairs) {
      const pid = nextPairId++;
      bands.push({
        video_id: group.video_a_id,
        start_frame: pair.a_start_frame,
        end_frame: pair.a_end_frame,
        start_seconds: pair.a_start_seconds,
        end_seconds: pair.a_end_seconds,
        similarity: pair.similarity,
        pair_id: pid,
      });
      bands.push({
        video_id: group.video_b_id,
        start_frame: pair.b_start_frame,
        end_frame: pair.b_end_frame,
        start_seconds: pair.b_start_seconds,
        end_seconds: pair.b_end_seconds,
        similarity: pair.similarity,
        pair_id: pid,
      });
    }
  }

  if (bands.length === 0) return [];

  const uf = new UnionFind(bands.length);

  // Union the two sides of each pair (they witness the same moment by definition).
  const byPair = new Map<number, number[]>();
  for (let i = 0; i < bands.length; i++) {
    const arr = byPair.get(bands[i].pair_id);
    if (arr) arr.push(i);
    else byPair.set(bands[i].pair_id, [i]);
  }
  for (const idxs of byPair.values()) {
    for (let i = 1; i < idxs.length; i++) uf.union(idxs[0], idxs[i]);
  }

  // Within each video, union bands whose frame ranges overlap or touch (within MERGE_GAP_FRAMES).
  const byVideo = new Map<string, number[]>();
  for (let i = 0; i < bands.length; i++) {
    const arr = byVideo.get(bands[i].video_id);
    if (arr) arr.push(i);
    else byVideo.set(bands[i].video_id, [i]);
  }
  for (const idxs of byVideo.values()) {
    idxs.sort((a, b) => bands[a].start_frame - bands[b].start_frame);
    for (let i = 1; i < idxs.length; i++) {
      const prev = bands[idxs[i - 1]];
      const cur = bands[idxs[i]];
      if (cur.start_frame - prev.end_frame <= MERGE_GAP_FRAMES) {
        uf.union(idxs[i - 1], idxs[i]);
      }
    }
  }

  // Bucket bands by component root.
  const byRoot = new Map<number, number[]>();
  for (let i = 0; i < bands.length; i++) {
    const r = uf.find(i);
    const arr = byRoot.get(r);
    if (arr) arr.push(i);
    else byRoot.set(r, [i]);
  }

  // Collapse each component into a Moment.
  const moments: Moment[] = [];
  for (const idxs of byRoot.values()) {
    const witnessByVideo = new Map<string, MomentWitness>();
    let totalSimilarity = 0;
    for (const i of idxs) {
      const b = bands[i];
      totalSimilarity += b.similarity;
      const w = witnessByVideo.get(b.video_id);
      if (w) {
        w.start_frame = Math.min(w.start_frame, b.start_frame);
        w.end_frame = Math.max(w.end_frame, b.end_frame);
        w.start_seconds = Math.min(w.start_seconds, b.start_seconds);
        w.end_seconds = Math.max(w.end_seconds, b.end_seconds);
        w.mean_similarity =
          (w.mean_similarity * w.band_count + b.similarity) / (w.band_count + 1);
        w.band_count += 1;
      } else {
        witnessByVideo.set(b.video_id, {
          video_id: b.video_id,
          start_frame: b.start_frame,
          end_frame: b.end_frame,
          start_seconds: b.start_seconds,
          end_seconds: b.end_seconds,
          mean_similarity: b.similarity,
          band_count: 1,
        });
      }
    }
    const witnesses = [...witnessByVideo.values()].sort(
      (a, b) => a.start_seconds - b.start_seconds,
    );
    const meanSimilarity = totalSimilarity / idxs.length;
    const longest = Math.max(
      ...witnesses.map((w) => w.end_frame - w.start_frame),
    );
    const representative = Math.min(...witnesses.map((w) => w.start_seconds));
    moments.push({
      id: momentId(witnesses, representative),
      witnesses,
      witness_count: witnesses.length,
      band_count: idxs.length,
      mean_similarity: meanSimilarity,
      longest_witness_frames: longest,
      representative_seconds: representative,
    });
  }

  moments.sort((a, b) => {
    if (a.witness_count !== b.witness_count) return b.witness_count - a.witness_count;
    if (a.mean_similarity !== b.mean_similarity) return b.mean_similarity - a.mean_similarity;
    return a.representative_seconds - b.representative_seconds;
  });

  return moments;
}

/** Stable-but-readable moment id. Includes the witness videos and the
 *  representative timecode so that adding a new pair (which may shift bands)
 *  yields a different id and re-renders correctly. */
function momentId(witnesses: MomentWitness[], representative: number): string {
  const sig = witnesses
    .map((w) => `${w.video_id.slice(0, 8)}@${Math.round(w.start_seconds * 100)}-${Math.round(w.end_seconds * 100)}`)
    .sort()
    .join("|");
  return `m:${Math.round(representative * 100)}:${sig}`;
}

/** A moment passes the "auto-suggest sync group" filter when it has multiple
 *  witnesses, a tight mean similarity, and a long-enough band — short enough
 *  to be a moving body, but not a single flash. */
export interface AutoSyncFilter {
  minWitnessCount: number;
  minMeanSimilarity: number;
  minBandSeconds: number;
}

export const DEFAULT_AUTO_SYNC: AutoSyncFilter = {
  minWitnessCount: 2,
  // Tight cosine — auto-suggest only the strongest matches. Investigators
  // can still inspect-and-save weaker matches manually from the Scenes tab.
  minMeanSimilarity: 0.9,
  minBandSeconds: 3,
};

export function isAutoSyncCandidate(
  moment: Moment,
  videoFps: Map<string, number>,
  filter: AutoSyncFilter = DEFAULT_AUTO_SYNC,
): boolean {
  if (moment.witness_count < filter.minWitnessCount) return false;
  if (moment.mean_similarity < filter.minMeanSimilarity) return false;
  // Use the longest witness for "band length" since shorter witnesses are
  // probably partial captures of the same event.
  const longest = moment.witnesses.reduce<{ frames: number; fps: number }>(
    (acc, w) => {
      const length = w.end_frame - w.start_frame;
      if (length > acc.frames) return { frames: length, fps: videoFps.get(w.video_id) ?? 30 };
      return acc;
    },
    { frames: 0, fps: 30 },
  );
  const seconds = longest.frames / longest.fps;
  return seconds >= filter.minBandSeconds;
}

/** Compute the per-witness offset_frames such that all witnesses sit at master
 *  timeline t=0 at the moment's start. Returns one offset per witness; the
 *  reference witness (lowest start_frame) gets 0.
 *
 *  These offsets are what we POST to `/sync-groups` when the user accepts an
 *  auto-suggested or moment-derived sync group: they are the answer to "given
 *  that all these clips show the same moment, where on the master timeline
 *  does each clip's t=0 sit?"
 */
export function syncOffsetsForMoment(
  moment: Moment,
  fps: Map<string, number>,
): Array<{ video_id: string; offset_frames: number }> {
  // Reference: the witness whose start_seconds is smallest (i.e. the camera
  // that started recording earliest by wall-clock proxy). Its offset is 0.
  // Each other witness's offset is computed in master-timeline units (the
  // reference fps), so the master timeline runs at the reference's fps.
  if (moment.witnesses.length === 0) return [];
  const ref = moment.witnesses[0];
  const refFps = fps.get(ref.video_id) ?? 30;
  return moment.witnesses.map((w) => {
    const witnessFps = fps.get(w.video_id) ?? refFps;
    // Master frame at which this witness's frame 0 should sit:
    //   t_witness_master_seconds = ref.start_seconds - w.start_seconds + 0
    // → offset = (ref.start_seconds - w.start_seconds) * refFps
    // … minus any frames already elapsed inside the witness when the moment
    // begins (because we're measuring the moment, not the start of recording).
    const offsetSeconds = ref.start_seconds - w.start_seconds;
    const offsetFrames = Math.round(offsetSeconds * refFps);
    void witnessFps; // refFps drives the master timeline; per-witness fps captured via probe
    return { video_id: w.video_id, offset_frames: offsetFrames };
  });
}

/** Build a Map from video id to its fps for quick lookups when computing offsets. */
export function fpsMap(videos: VideoRead[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const v of videos) m.set(v.id, v.fps ?? 30);
  return m;
}

// ---------------------------------------------------------------------------
// Union-find — small and unexported, used only by computeMoments.
// ---------------------------------------------------------------------------

class UnionFind {
  private parent: Int32Array;
  private rank: Int8Array;

  constructor(n: number) {
    this.parent = new Int32Array(n);
    for (let i = 0; i < n; i++) this.parent[i] = i;
    this.rank = new Int8Array(n);
  }

  find(i: number): number {
    let x = i;
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]]; // path compression
      x = this.parent[x];
    }
    return x;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra] < this.rank[rb]) this.parent[ra] = rb;
    else if (this.rank[ra] > this.rank[rb]) this.parent[rb] = ra;
    else {
      this.parent[rb] = ra;
      this.rank[ra]++;
    }
  }
}
