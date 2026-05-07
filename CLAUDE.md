# CLAUDE.md

Guidance for Claude Code when working in this repo.

## What this is

A self-hosted video investigation tool. Investigators create **incidents**, ingest videos into them, **explore** the footage with NLE-style controls (timeline, waveform, motion track, frame-stepping), mark **points and segments** of interest, follow likely shared moments that perceptual-hash matching surfaces across cameras, **assemble** clips into multi-track sequences, and **export** the result as Adobe Premiere XML.

The user is an investigator. Originals are evidence. Treat them accordingly.

## Hard rules

1. **Originals are never modified.** Never write to, re-encode, rename, or move files in `data/incidents/*/originals/`. All processing reads originals and writes derived assets to `data/incidents/*/derived/<video_id>/`. If a workflow seems to require touching the original, stop and ask.
2. **Hash before anything else.** SHA-256 of the original is computed and stored before any other ingest job runs. If hashing fails, the video is rejected. The hash is immutable once stored.
3. **Frame number is the source of truth, not timestamp.** Markers store both, but on conflict frame number wins. Premiere XML export uses frames. Never round timestamps when computing frame numbers — use the source FPS exactly.
4. **Derived assets are disposable, originals are not.** Anything in `derived/` can be regenerated from the original. Treat it that way: don't add features that depend on derived data being irrecoverable.
5. **No network calls during ingest or playback.** This is a local tool. No telemetry, no CDN fetches, no external APIs at runtime. Build-time package installs are fine.
6. **Don't invent fields on the data model.** If a feature seems to need a new column or job type, propose it in chat first; don't silently add it.

## Architecture

Four containers, orchestrated by `docker compose`:

- **nginx** — serves the frontend build and media files (range requests, caching). The video element fetches proxies directly from nginx, not through the backend.
- **backend** — FastAPI. Only the API. No file serving, no ffmpeg.
- **worker** — Python container with ffmpeg installed. Pulls jobs from the database, runs ingest pipeline. Two pools: an *analysis* pool (waveforms / thumbs / motion / hash / probe / phash; default `min(CPU_COUNT // 2, 3)`, env `WORKER_MAX_CONCURRENCY`) and a dedicated *proxy* pool (default 1, env `PROXY_MAX_CONCURRENCY`). The split keeps the proxy job — which gates playback — from sitting behind analysis jobs for a CPU slot. ffmpeg progress prints can exceed asyncio's 64 KiB readline default, so [worker/app/jobs/base.py](worker/app/jobs/base.py) bumps the subprocess pipe limit to 10 MiB and replaces `readline()` with a `readuntil()`-based `read_pipe_line()` shim that survives `LimitOverrunError`.
- **frontend** — built by Vite, served by nginx. React + TypeScript.

SQLite lives in `./data/incidents.db`. No separate database container. The backend and worker both open it; SQLite's WAL mode handles the concurrency.

### Storage layout

```
data/
├── incidents.db
└── incidents/
    └── <incident_id>/
        ├── originals/
        │   └── <original_filename>
        └── derived/
            └── <video_id>/
                ├── proxy.mp4
                ├── waveform_10ms.bin
                ├── waveform_100ms.bin
                ├── waveform_1s.bin
                ├── thumbs_1s.jpg
                ├── thumbs_1s.json
                ├── thumbs_5f.jpg
                ├── thumbs_5f.json
                ├── motion.json
                └── phashes.json
```

`<video_id>` is a UUID, not the filename. Filenames can collide; UUIDs don't.

## Data model

- **Incident** — `id`, `name`, `case_number`, `created_at`, `investigator`, `notes`
- **Video** — `id`, `incident_id`, `original_path`, `original_filename`, `original_hash` (sha256), `fps`, `r_frame_rate`, `avg_frame_rate`, `duration_seconds`, `frame_count`, `width`, `height`, `codec`, `audio_codec`, `created_at`. `fps` is canonical (CFR-coerced); `r_frame_rate` and `avg_frame_rate` are stored verbatim from ffprobe so VFR sources can be recognised after the fact.
- **ProcessingJob** — `id`, `video_id`, `kind` (`hash` | `probe` | `proxy` | `waveform_10ms` | `waveform_100ms` | `waveform_1s` | `thumbs_1s` | `thumbs_5f` | `motion` | `phash` | `vision`), `status` (`pending` | `processing` | `ready` | `failed`), `progress` (0-100), `error`, `attempts`, `worker_id`, `claimed_at`, `started_at`, `finished_at`, `created_at`. Claims are atomic via `UPDATE ... RETURNING`; the worker's startup reconciler resets stale `processing` rows so a crashed worker can't leak hung jobs.
- **Identity** — `id`, `incident_id`, `label`, `kind` (free-text — used to be person/vehicle/object, now anything: "Police", "Medical", etc.), `notes`, `color`, `locked`, timestamps. **IdentityMember** binds a `VideoDetection` to an Identity with `source` ("manual" | "auto") and `confidence`. **IdentityExclusion** is the negative side ("this detection is NOT this identity"). Used to surface curated *types* of people / objects under the Browse-mode Types tab.
- **VideoDetection** — `id`, `video_id`, `frame_number`, `class_name`, `confidence`, normalized bbox, `embedding` (DINOv2 bytes), `encoder` — produced by the `vision` ingest job.
- **VideoFrameEmbedding** — full-frame DINOv2 embedding per sampled frame, separate from per-detection embeddings so crop search can target either kind.
- **WorkerHeartbeat** — `(worker_kind, host)`-keyed liveness rows the host vision/proxy workers upsert every 30s. Powers the Settings vision-acceleration panel and the workspace-level WorkersBanner.
- **Marker** — `id`, `video_id`, `kind` (`point` | `segment`), `start_frame`, `start_seconds`, `end_frame` (null for points), `end_seconds` (null for points), `label`, `description`, `category`, `color`, `created_at`, `created_by`
- **MarkerCategory** — `id`, `slug`, `label`, `color`, `icon` (optional, slug `^[a-z0-9-]{1,32}$`), `sort_order`. Editable from the Settings page.
- **SyncGroup** — `id`, `incident_id`, `name` — for the multi-video synchronized timeline
- **SyncMember** — `id`, `sync_group_id`, `video_id`, `offset_frames` — per-video offset relative to group t=0
- **Assembly** — `id`, `incident_id`, `name`, `frame_rate`, `ntsc`, `created_at`. A multi-track sequence scoped to one incident; exports as a `<sequence>` in Premiere XML.
- **AssemblySegment** — `id`, `assembly_id`, `video_id`, `source_in_frame`, `source_out_frame`, `track_index`, `sequence_start_frame`, `label`, `created_at`. One clip on one track. Same-track segments cannot overlap (server validates; PATCH returns 409).
- **VideoPhash** — `id`, `video_id`, `frame_number`, `seconds`, `phash` (signed int64; the unsigned 64-bit DCT hash is round-tripped through two's-complement helpers in [common/video_explorer_common/db/models.py](common/video_explorer_common/db/models.py) so SQLite can store it as a signed integer).

Markers store `start_frame` AND `start_seconds`. Frame is canonical; seconds is for display and for systems that don't use frames.

## Ingest pipeline

When a video is registered, jobs are enqueued in this order. Earlier jobs unblock UI features; later jobs add richness.

1. `hash` — SHA-256. Required. If this fails, the video is rejected.
2. `probe` — ffprobe metadata. Required. After this completes, the video appears in the UI.
3. `proxy` — H.264 main profile, 720p max, all-intra (`-g 1 -keyint_min 1`), `+faststart`, AAC 128k, framerate matches source exactly. After this completes, playback works.
4. `waveform_1s` — coarse peaks. Timeline waveform starts populating.
5. `thumbs_1s` — coarse thumbnail sprite. Timeline strip starts populating.
6. `waveform_100ms`, `waveform_10ms` — finer waveforms for zoomed-in views.
7. `thumbs_5f` — fine thumbnail sprite for zoomed-in views.
8. `motion` — per-second scene-change signal via ffmpeg `select='gt(scene,0)'`.
9. `phash` — 64-bit DCT perceptual hash for sampled frames. Reads the existing `thumbs_1s` sprite (no extra ffmpeg pass), samples each scene-change boundary from `motion.json` plus a floor of every 10 s, capped at 600 frames per video. Writes `phashes.json` and one `VideoPhash` row per sample. Powers cross-incident reverse-phash search (`/phash-search`) and exact-near-duplicate detection. **Cross-camera scene matching switched to DINOv2 cosine** — see the API shape section below; phash was retired from that service because DCT is not viewpoint-invariant.

The frontend reads job status per-video and progressively reveals features. Don't gate the whole video on all jobs being ready.

`phash` is enqueued the moment `thumbs_1s` is `ready`, via an atomic `INSERT ... WHERE NOT EXISTS` in [worker/app/runner.py](worker/app/runner.py). Motion is *optional* input — phash falls back to floor-only sampling if motion is missing or stuck. The kind-priority CASE in the claim SQL ranks motion (8) before phash (9), so when both are pending the worker drains motion first naturally. `backfill_phash_jobs()` runs at worker boot to enqueue `phash` for any pre-existing video that's past `thumbs_1s` but missing one — idempotent, safe to run on every start.

### Proxy ffmpeg recipe

```
ffmpeg -i <original> \
  -c:v libx264 -profile:v main -preset $PROXY_X264_PRESET \
  -crf 23 -g 1 -keyint_min 1 \
  -vf "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2" \
  -c:a aac -b:a 128k \
  -vsync cfr \
  -movflags +faststart \
  <derived>/proxy.mp4
```

`-vsync cfr` handles VFR sources (some body cams) by converting to constant framerate. Without it, frame-accurate seeking drifts.

`PROXY_X264_PRESET` defaults to `veryfast` (~1.5–2× faster than `fast` at the same CRF). All other flags are load-bearing: `-g 1 -keyint_min 1` (all-intra) makes every frame a keyframe so seeking via `requestVideoFrameCallback` is frame-accurate; the scale filter caps at 720p with `force_divisible_by=2` so libx264 / yuv420p (which requires even dimensions) doesn't reject odd-aspect sources; `+faststart` puts the moov atom at the front so HTTP range requests work. Don't change those without a chat first. The preset is the only safe knob; bumping it to `superfast` or `ultrafast` trades file size for encode speed but doesn't affect frame fidelity.

### Hardware acceleration on macOS (optional)

The container's libx264 path works everywhere but can't reach Apple's Media Engine — Docker Desktop runs containers in a Linux VM with no access to `videotoolbox`. For Apple Silicon hosts, an **optional** host-side proxy worker runs natively on the Mac and uses `h264_videotoolbox` for ~5–8× faster proxy encodes. Everything else (hash / probe / waveform / thumbs / motion) stays in the container.

Two-process design: the container's analysis pool keeps doing all non-proxy work; a stdlib-only Python script (`scripts/proxy_worker_host.py`) polls the same SQLite DB and claims only `kind='proxy'` jobs. Path translation is automatic — the host worker rewrites stored `/data/...` paths through `DATA_ROOT`.

To enable:

1. `brew install ffmpeg` on the host.
2. Set `PROXY_MAX_CONCURRENCY=0` in `.env` and run `docker compose up -d worker` (NOT `restart` — `restart` doesn't re-read `.env`) so the in-container proxy pool is empty. Otherwise both processes race to claim the same proxy jobs. Note that any new env var also has to be wired through the worker's `environment:` block in `docker-compose.yml` to reach the container.
3. Either `make proxy-worker` (foreground; like `docker compose up`'s vibe) or `make install-proxy-launchd` (background, runs at login, restarts on crash). `make uninstall-proxy-launchd` reverses the launchd install.

To disable: `make uninstall-proxy-launchd` (if installed), unset `PROXY_MAX_CONCURRENCY` in `.env`, restart the worker container. The container's libx264 path takes over with zero code changes.

The host worker is **strictly optional**. It is not required for the app to function — colleagues on Linux, on Intel Macs, or who just don't want to install ffmpeg can ignore it entirely. The container path remains the default, working setup.

The host worker speaks raw SQL against `processing_jobs` and `videos`; if those columns change, `scripts/proxy_worker_host.py` needs the matching update. The schema is the source of truth; the script is the dependent.

### Videotoolbox ffmpeg recipe (host worker only)

```
ffmpeg -i <original> \
  -c:v h264_videotoolbox -profile:v main \
  -q:v $PROXY_VT_QUALITY -allow_sw 1 \
  -g 1 -keyint_min 1 \
  -vf "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2" \
  -c:a aac -b:a 128k \
  -vsync cfr \
  -movflags +faststart \
  <derived>/proxy.mp4
```

videotoolbox uses a quality scale (1–100, higher is better) instead of CRF; `PROXY_VT_QUALITY=60` is roughly comparable to libx264 CRF 23 at 720p. `-allow_sw 1` lets ffmpeg fall back to videotoolbox's software path if the hardware encoder is unavailable (e.g., inside a Mac VM); better than failing the job. All other flags match the libx264 recipe so the resulting proxy is interchangeable from the player's perspective.

### Vision acceleration on macOS (host worker)

The `vision` ingest job (DINOv2 frame + per-detection embeddings) and **all live visual-search queries** run through a host-side launchd worker on Apple Silicon — same rationale as the host proxy worker, but the win is bigger: MPS embedding is ~5× faster than CPU torch, *and* keeping torch out of the backend image saves ~500 MB.

Two surfaces:

1. **Ingest** — claims `vision` jobs from the backend's `/api/_internal/host-vision/*` endpoints, embeds, posts results back. Same heartbeat / claim / reconcile contract as the proxy host worker.
2. **Live queries** — a stdlib `ThreadingHTTPServer` on `127.0.0.1:8765` exposes:
   - `GET /health` → `{ok, encoder}`
   - `POST /embed-image` → request body is JPEG/PNG bytes, response is raw float32 LE embedding bytes (same byte format as stored embeddings, so the result is directly comparable)

   Backend's `visual-search/from-frame-region` and `visual-search/from-image` extract the frame (or accept the upload), JPEG-encode it, POST to this URL via [backend/app/services/host_vision_query.py](backend/app/services/host_vision_query.py), then run the cosine NN search with whatever bytes come back. If the host URL is unset OR the worker is unreachable, the backend falls back to in-process torch when available, otherwise returns a 503 that the **WorkersBanner** turns into an actionable "start the worker" message.

Setup: `make install-vision-worker` (one-time venv + weights), then either `make vision-worker` (foreground) or `launchctl start com.video-explorer.vision-worker` (background). `make uninstall-vision-worker` reverses the launchd install.

`VISION_HOST_QUERY_URL` defaults to `http://host.docker.internal:8765` in `docker-compose.yml`; an `extra_hosts: host.docker.internal:host-gateway` line keeps the route working on Linux Docker too.

### Waveform peaks format

Binary, little-endian, interleaved min/max int16 pairs. One pair per bucket. Header: `magic(4) version(uint8) channels(uint8) sample_rate(uint32) bucket_size_samples(uint32) num_buckets(uint32)`. Document the format in `backend/app/ingest/waveform.py` — the frontend parser must match exactly.

## Frontend

React + TypeScript + Vite. The timeline component is the heart of the app.

### Routes

Wired in [frontend/src/App.tsx](frontend/src/App.tsx). `<TooltipProvider>` and `<CommandPalette />` (Cmd/Ctrl+K) wrap all routes app-level.

- `/` — IncidentsList
- `/search` — image-upload reverse search (phash + DINOv2 embedding) across the whole library
- `/settings` — Settings (marker-category CRUD, proxy storage, vision-acceleration panel)
- `/incidents/:id` — **WorkspaceLayout** (chrome) with five nested modes:
  - index → **BrowseMode** (was CaseBoard)
  - `videos/:videoId` → **MarkMode** (was VideoReview)
  - `sync-groups/:sgId` → **SyncMode** (was SyncReview)
  - `assemblies/:aid` → **ComposeMode** (was AssemblyBuilder)
  - `deliver` → **DeliverMode**

### Workspace shell

[frontend/src/components/workspace/WorkspaceLayout.tsx](frontend/src/components/workspace/WorkspaceLayout.tsx) owns the chrome that survives mode switches: incident header (editable name, count strip, delete), the five-mode strip, the scene-match threshold chip, the autosave indicator, the multi-angle player dock, and the persistent [WorkersBanner](frontend/src/components/WorkersBanner.tsx) that flags missing required workers with copy-pasteable start commands. State lives in [useWorkspace](frontend/src/store/workspace.ts) — last-touched video / sync group / assembly per incident — so clicking "Mark" jumps back to where you were. The threshold chip is conditionally rendered — only visible on Browse Timeline/Scenes, Mark, and Compose, since those are the surfaces that consume scene matches; the chip's *value* is global regardless of visibility (Command Palette and the multi-angle dock keep reading it transparently).

### Browse mode

[frontend/src/pages/BrowseMode.tsx](frontend/src/pages/BrowseMode.tsx) — the index of an incident. Two-column layout: left is a tabbed panel (**Timeline / Scenes / Markers / Types**); right is the activity rail that swaps to an inspector when a scene, marker, or video is selected.

Selection is mutually exclusive and lives in the Zustand store [frontend/src/store/caseBoardSelection.ts](frontend/src/store/caseBoardSelection.ts) — one selection at a time, plus active tab, hover state for cross-lane highlighting, the scene-confidence threshold, and the multi-angle player visibility flag.

The **Types** tab ([components/caseboard/TypesTab.tsx](frontend/src/components/caseboard/TypesTab.tsx)) is the People & Things workflow reframed for visual-category matching ("all police uniforms in this incident") rather than per-person identity. Default cosine threshold 0.50 — at this looseness DINOv2 person crops cluster by uniform / silhouette / colour. The slider is labelled Tight ↔ Loose; tightening past ~0.85 splits one type into individual people. Backed by the same `Identity` + `IdentityMember` model under the hood.

**Moments** are the transitive closure of cross-camera scene-match pairs, computed client-side by `computeMoments()` in [frontend/src/lib/moments.ts](frontend/src/lib/moments.ts). Two pairs collapse into one moment if they overlap or touch within `MERGE_GAP_FRAMES = 30`. Sorted by witness count (desc) then mean cosine similarity (desc — higher = stronger). `syncOffsetsForMoment()` derives per-witness `offset_frames` for one-click sync-group creation.

Components live under [frontend/src/components/caseboard/](frontend/src/components/caseboard/): `MasterTimeline`, `MomentsList`, `AllMarkersTable`, `MomentInspector`, `MarkerInspector`, `VideoInspector`, `RailAtRest`, `SuggestedSyncCard`, `masterTimeline.helpers.ts`.

### Assembly editor

[frontend/src/pages/AssemblyBuilder.tsx](frontend/src/pages/AssemblyBuilder.tsx) — three-pane layout (source clips palette | multi-track timeline | selected-clip details). Components in [frontend/src/components/assembly/](frontend/src/components/assembly/); pure helpers (`nextSequenceStartFrame`, `nextOpenTrack`) in [frontend/src/lib/assembly.ts](frontend/src/lib/assembly.ts).

Editing is optimistic: drags update local state during the gesture and PATCH on pointerup. Server returns 409 on overlap → frontend reverts. Clip color comes from `hueForVideo()` so all clips from the same source are visually cohesive. Below the timeline, [frontend/src/components/preview/PlayheadCompareStrip.tsx](frontend/src/components/preview/PlayheadCompareStrip.tsx) shows a frame-accurate sprite preview of every clip at the current playhead — the same component is shared with SyncReview.

### SyncReview (rewritten)

[frontend/src/pages/SyncReview.tsx](frontend/src/pages/SyncReview.tsx) is now a vertical split: a live preview row up top (one tile per member, all driven by the shared playhead with per-member offsets) and a `MultiLaneSyncTimeline` below for nudging.

Snap workflow: click a marker on the reference lane, then a marker on another lane → `SnapBanner` appears with the proposed offset, Enter commits. Math in [frontend/src/components/sync/syncMath.ts](frontend/src/components/sync/syncMath.ts) (covered by `syncMath.test.ts`).

### Multi-angle player

[frontend/src/components/MultiAnglePlayer.tsx](frontend/src/components/MultiAnglePlayer.tsx) — transient overlay (≤4 angles) opened from MomentInspector / SceneMatchStrip / Deliver. All angles play simultaneously; the leader's `requestVideoFrameCallback` drives a master frame counter that re-seeks any follower whose drift exceeds `SYNC_TOLERANCE_FRAMES = 3`. Followers are muted so only the leader carries audio. Esc dismisses; no persistence.

### Scene-match surfaces

On VideoReview, `SceneMatchStrip` quietly hides when no matches at the current frame; on hit, shift-click a thumb opens the multi-angle player. Deep-link contract: `?seek=<frame>&sourceVideo=<id>&sourceFrame=<frame>` shows `MatchSourceBanner` ("back to source"); banner self-dismisses on first transport. The strip and the Case Board's Moments tab share the same TanStack query (`useIncidentSceneMatches(incidentId, threshold)`), so navigating between them is instant.

### Design system

Small UI primitives shared across the new pages:

- `Tooltip` / `Tip` — [frontend/src/components/Tooltip.tsx](frontend/src/components/Tooltip.tsx). Global provider mounted in App. `<Button>` accepts `shortcut` and `tip` props that auto-render a `<kbd>` tooltip on hover/focus.
- `Kbd` — keyboard-key labels.
- Tailwind: two parallel font scales — the original compact scale (`xs`–`2xl`) is reserved for the timeline / dense data; the new `prose-xs`–`prose-xl` scale is the default for inspectors and metadata pages. New `font-tabular` utility for tabular numerals (timecode, counts).

### Timeline rendering

The renderer in `frontend/src/timeline/Timeline.tsx` is **WebGL via PixiJS
v8**. Single `Application` with two child `Container`s:

- *static layer* — ruler + thumbs + waveform + motion + markers. Retained
  scene graph; rebuilt only on viewport / marker / selection / size / asset /
  tier change.
- *overlay layer* — single `Graphics` for the playhead. Pixi's `app.ticker`
  reads `usePlayhead.getState()` and `useViewport.getState()` directly each
  frame and updates `.x` / `.visible`. No React re-render, no Zustand
  subscription on the hot path.

DPR via `autoDensity: true` + `resolution: devicePixelRatio`. App
construction is deferred until the first non-zero `ResizeObserver` callback
(Safari throws on 0×0 contexts). `visibilitychange` toggles
`app.ticker.stop()` / `start()` so an idle tab doesn't burn battery. Marker
colors are converted from hex strings to numeric tints via `hexToNum` (Pixi
v8 dropped string-tint support). Ruler tick labels live in an HTML overlay
`<div>` instead of `BitmapText` to dodge font-rebuild jank on tier swap.

Renderer-agnostic logic lives under `frontend/src/timeline/shared/` (lane
geometry, tier picker, ruler math, hit-test, input wiring, color helpers).
Vitest covers `tiers.test.ts`, `hitTest.test.ts`, `ruler.test.ts`,
`util/frames.test.ts`, `util/waveform.test.ts` — all renderer-agnostic.

Principles that govern this renderer (and any future replacement):

- **Decouple playhead from React.** Playhead position lives in a Zustand store
  read directly by the renderer each frame. React re-renders only when
  markers, selection, zoom, or video change — never on playhead movement.
- **Virtualize aggressively.** Render only what's in the viewport at the
  current zoom level.
- **Multi-resolution data.** `pickThumbsTier` / `pickWaveformTier` in
  `frontend/src/timeline/shared/tiers.ts` swap between `1s ↔ 5f` thumbs and
  `1s ↔ 100ms ↔ 10ms` waveforms based on `framesPerPixel`. The adjacent finer
  tier is always preloaded so swap is flicker-free.

### Player

- HTML5 `<video>` element pointed at the proxy via nginx
- Frame stepping via `requestVideoFrameCallback`, not `currentTime` arithmetic
- Speed control: 0.25x, 0.5x, 1x, 2x, 4x, 8x, 16x with `preservesPitch = true`
- J/K/L transport (J reverse, K pause, L forward, repeat for faster)
- `,` and `.` for frame back/forward
- Arrow keys for ±1s, shift+arrow for ±10s
- `M` drops point marker, `I`/`O` set in/out for segment marker
- `f` opens the **CropSelector** — drag a rectangle on the current frame and the backend runs a region-based DINOv2 search across the incident. `Shift+F` opens the unified search panel (full-frame phash + embedding).
- `?` opens shortcut overlay ([frontend/src/components/ShortcutHelp.tsx](frontend/src/components/ShortcutHelp.tsx) — covers transport, markers, search, sync timeline, and assembly editor)

The frame-step path in [frontend/src/player/Player.tsx](frontend/src/player/Player.tsx) is fiddly — two FP traps to dodge. (1) `lastRvfcFrameRef` gates the follow-the-store effect so post-pause sub-frame drift between rVFC and the store doesn't ping-pong the video backwards. (2) Frame-step computes its base as `max(timeToFrame(currentTime), store.frame)` because the store can trail `currentTime` by one frame at pause (rVFC fires on presented frames), AND `currentTime` can read back as `N-1` after we set it to `N / fps` due to IEEE 754 round-trip — using either in isolation swallows a `,`/`.` press. Don't simplify without re-reading the comments.

### State

- **Server state**: TanStack Query against the FastAPI backend. Hooks live in [frontend/src/lib/queries.ts](frontend/src/lib/queries.ts). Newer additions worth knowing: `useIncidentSceneMatches(id, threshold)` (cached per threshold), `useIncidentAllMarkers(id)`, `useAssembly(id)` plus the assembly + segment mutations, `useRegenerateProxy(videoId)`, `useNukeAllProxies()`, `useProxyStorageStats()`.
- **Client state**: Zustand. Playhead, zoom, selection, hover state. Keep stores small and focused. `useCaseBoardSelection` ([frontend/src/store/caseBoardSelection.ts](frontend/src/store/caseBoardSelection.ts)) holds the Case Board's mutually-exclusive selection plus tab/threshold/multi-angle flags.
- **Don't put playhead in Query or React state.** It moves at 60Hz.
- **One SSE per page, not per row.** The Case Board mounts `useIncidentJobsLive(incidentId)` once. The single-video review page mounts `useJobsLive(videoId)`. Don't open a per-row EventSource — browsers cap concurrent SSE connections at ~6 per origin, so any list-of-N pattern hits a hard ceiling. Both hooks write into the same `["video", videoId, "jobs"]` query cache, so downstream components (`VideoRow`, `IngestStrip`) are transport-agnostic.

## Backend

- FastAPI, async throughout
- SQLAlchemy 2.x with async session
- Pydantic v2 for schemas
- SQLite in WAL mode
- Alembic for migrations from day one — even in v1, schema will change
- Background jobs are NOT FastAPI `BackgroundTasks`. The worker container handles them. The backend only enqueues.

### API shape

REST, resource-oriented. All endpoints under `/api/`.

- `GET/POST /incidents`, `GET/PATCH/DELETE /incidents/{id}`
- `GET/POST /incidents/{id}/videos`, `GET /incidents/{id}/test-videos`, `POST /incidents/{id}/videos/from-path` (dev-only path-ingest, gated by `DEV_INGEST_FROM_PATH`)
- `GET/DELETE /videos/{id}`, `GET /videos/{id}/jobs`
- `GET/POST /videos/{id}/markers`, `PATCH/DELETE /markers/{id}`
- `GET/POST/PATCH/DELETE /incidents/{id}/sync-groups` and `/sync-groups/{id}`; member CRUD at `/sync-groups/{id}/members` and `/sync-members/{id}`
- `GET/POST /incidents/{id}/assemblies`, `GET/PATCH/DELETE /assemblies/{id}`; segment CRUD at `POST /assemblies/{id}/segments`, `POST /assemblies/{id}/segments/from-marker`, `PATCH/DELETE /assembly-segments/{id}`
- `GET /incidents/{id}/scene-matches?threshold=<0..1>` — cross-camera matches via DINOv2 cosine similarity over `VideoFrameEmbedding` rows (higher = stronger; default 0.85). Returned as groups of band-collapsed pairs. Phash is *not* used for this endpoint — it lives on for `/phash-search` and `/duplicates` only.
- `GET /incidents/{id}/audio-sync-candidates?threshold=<0..1>` — pairs of videos with strong audio cross-correlation overlap; SyncReview's "Suggest from audio" button reads this
- `GET /incidents/{id}/duplicates`, `GET /videos/{id}/duplicate-of` — exact-hash dedup surface (separate from phash scene matching)
- `GET /phash-search?phash=<int64>&threshold=<0-64>&top_k=<n>&exclude_video=<id>` — cross-incident reverse phash lookup
- **Visual search** (DINOv2 embedding, routed through the host vision worker — see *Vision-acceleration* below):
  - `POST /visual-search/from-image` — multipart image upload
  - `POST /visual-search/from-frame-region` — JSON `{video_id, frame, bbox?}`; the `f`-shortcut crop tool lives on this
  - `POST /visual-search/from-detection/{id}` — re-ID using a stored detection's embedding (no live encoding required)
- **Identities / People & Things → Types**:
  - `GET/POST /incidents/{id}/identities`, `PATCH/DELETE /identities/{id}`
  - `GET /incidents/{id}/auto-clusters?threshold=&classes=&hide_assigned=` — union-find clustering over the embedding library; default threshold 0.50
  - `POST /identities/{id}/members`, `DELETE /identity-members/{id}`, `POST /identities/{id}/exclusions`
  - `GET /videos/{id}/detections?frame=&radius=` — detection overlay for the player
  - `GET /incidents/{id}/detection-summary` — per-class counts for the Types tab gating
- **Worker liveness**:
  - `GET /vision/status` — most-recent vision-worker heartbeat (Settings page)
  - `GET /workers/status` — aggregate liveness across docker analysis worker, host vision worker, host proxy worker; powers the persistent WorkersBanner
- Marker category create/update/read carry an optional `icon` field (slug)
- `GET /incidents/{id}/export.xml` — Premiere XML download (incident-wide)
- `GET /assemblies/{id}/export.xml` — Premiere XML download (single assembly)

Status updates use Server-Sent Events. Two variants:

- `GET /videos/{id}/jobs/stream` — single-video stream, used by the video review page.
- `GET /incidents/{id}/jobs/stream` — multiplexed stream covering every video in the incident. Snapshot payload shape: `{"videos": {"<video_id>": [jobs...], ...}}`, including only videos whose digest changed since the last tick (full snapshot on first tick; videos that disappear emit `[]` so the client cache can drop them). Used by the incident detail / ingest page so we don't open one EventSource per video and trip the browser's ~6 per-origin EventSource cap once an incident has many videos.

Both handlers poll the DB at 250 ms while at least one client is connected; heartbeats every 15 s. Frontend cache shape is identical (`["video", videoId, "jobs"]`), so consumers don't care which transport populated it.

A **diagnostic API** lives under `/api/_diag/*` (gated by `ENABLE_DIAGNOSTICS`, default on). Endpoints worth knowing about: `health/full`, `config`, `jobs` (filterable + log tail per job), `jobs/{id}/requeue` (mutating; resets `failed`/`processing` jobs to `pending`), `videos/{id}/files` (expected vs. actual derived assets on disk), `sse/recent`, `incidents/{id}/export-preview` (XML without download). Treat these as load-bearing for debugging the running stack — they exist precisely so we don't write ad-hoc scripts.

Structured JSON logs go to stdout (filterable with `jq`) and to `data/logs/{backend,worker}.log`. Per-job ffmpeg stderr is captured to `data/logs/jobs/<job_id>.log` and surfaced via `GET /api/_diag/jobs/{id}`.

## Premiere XML export

Adobe Premiere accepts the legacy Final Cut Pro 7 XML format. Build a generator module (`backend/app/export/premiere_xml.py`), don't template strings.

- Each video → `<clipitem>` with frame-based `<in>`/`<out>` referencing the original (not the proxy)
- Each marker → `<marker>` element inside the clipitem, with `<in>` and `<out>` in frames
- Sync groups → a `<sequence>` with stacked video tracks, offsets applied per clipitem
- Assemblies → a `<sequence>` per assembly, built by `build_assembly_sequence()` in [backend/app/export/premiere_xml.py](backend/app/export/premiere_xml.py). Sequence rate = the assembly's `frame_rate`/`ntsc`; per-clip rate stays the source video's fps. `_markers_inside()` filters and rebases each video's markers to the clip's source-frame window before emitting them. Standalone single-assembly download lives at `GET /api/assemblies/{id}/export.xml`.
- Use the original's framerate in the rate element, not the proxy's (they should match anyway, but be explicit)

The export references **original** file paths. The investigator opens the XML in Premiere on the host with the originals available; proxies are an internal implementation detail.

`<pathurl>` must reflect the **host** filesystem path, not the container's `/data/...` mount. The `HOST_DATA_ROOT` env var is the host's absolute path of the data directory; the export rewrites container paths through it. If a future contributor sees `pathurl` starting with `/data/` they've forgotten to set `HOST_DATA_ROOT`.

## Testing

- **Backend**: pytest, async. Test the ingest pipeline with small fixture videos. Test XML export against a golden file.
- **Frontend**: Vitest for logic (timeline math, frame/time conversions, marker operations). Playwright for the player and timeline interactions.
- **Critical math has unit tests.** Frame ↔ time conversions, zoom transforms, marker hit-testing, phash band collapse, moment transitive closure, sync snap math. These are the things that, when wrong, cause silent data corruption.

Test fixtures live in `tests/fixtures/`. The user will provide a set of test videos — do not commit them; reference them via a `TEST_VIDEOS_DIR` env var.

Notable test files for the post-MVP wave: [backend/tests/test_assemblies.py](backend/tests/test_assemblies.py), [backend/tests/test_export_assembly.py](backend/tests/test_export_assembly.py), [backend/tests/test_scene_matches.py](backend/tests/test_scene_matches.py), [worker/tests/test_phash_sampling.py](worker/tests/test_phash_sampling.py), [worker/tests/test_pipe_line_overflow.py](worker/tests/test_pipe_line_overflow.py), [frontend/src/components/sync/syncMath.test.ts](frontend/src/components/sync/syncMath.test.ts), [frontend/src/lib/moments.test.ts](frontend/src/lib/moments.test.ts), [frontend/src/components/MatchSummary.test.tsx](frontend/src/components/MatchSummary.test.tsx).

## Phase plan

All phases from the original roadmap ship. The WebGL port from phase 3c is
the live renderer; the prior 2D-canvas path has been removed.

- ✅ **Phase 1**: Docker scaffold (four containers), incident CRUD, list + detail UI.
- ✅ **Phase 2**: Ingest pipeline — upload + dev path-ingest, hash, probe, all derived assets, worker with bounded concurrency, job-status SSE.
- ✅ **Phase 3a**: Player (HTML5 `<video>` + `requestVideoFrameCallback`), J/K/L transport.
- ✅ **Phase 3b**: Point and segment markers, side panel, edit panel, keyboard shortcuts.
- ✅ **Phase 3c**: Motion lane, multi-resolution thumb / waveform tier swap, **WebGL/PixiJS timeline renderer**.
- ✅ **Phase 4**: Multi-video sync mechanics — `SyncGroup` / `SyncMember`, per-lane `offset_frames`, shared playhead. (User-side validation deferred until purpose-built sync test data exists.)
- ✅ **Phase 5**: Premiere XML export — typed-dataclass FCP7 generator, golden-file test, host-path rewrite via `HOST_DATA_ROOT` so Premiere finds the originals.
- ✅ **UI revision**: Per-video marker summary on the incident detail page (`MarkerSummary` mini-strip + counts + category swatches; click-to-seek deep-links via `?seek=` / `?marker=`).
- ✅ **Bulk test-video ingest**: `frontend/src/components/TestVideoBrowser.tsx` renders the recursive `/test-videos` listing as a folder tree (groups by `relative_path` prefix on the client; the backend already recurses via `rglob`). Per-folder tri-state checkbox, top-level "Select all unadded", and a bulk-register runner that fires `from-path` POSTs with bounded concurrency (4 in flight) — needed because investigators dropping ≥10 evidence clips into an incident shouldn't have to click Register N times. Pairs with the incident-scoped SSE above; the per-row stream pattern would have ceilinged the ingest UI at ~5 videos.
- ✅ **Phase 6 — Cross-angle discovery & assembly**: `phash` ingest job + `VideoPhash` table + scene-match service (numpy all-pairs Hamming + 2 s band collapse); Case Board hub with Moments transitive closure and per-selection inspectors; multi-angle player overlay; multi-lane SyncReview rewrite with click-click snap workflow; Assembly + AssemblySegment data model, three-pane builder, multi-track Premiere XML export, single-assembly download endpoint; Deliver pre-flight validator; global Command Palette (Cmd/Ctrl+K); Tooltip / Kbd primitives; marker-category icon support; Settings page CRUD for marker categories and proxy storage; per-video `MatchSummary` strip on incident detail.
- ✅ **Phase 7 — Visual signatures & V3 workspace**: DINOv2 vision ingest job (host MPS worker on Apple Silicon, in-container CPU fallback elsewhere); `VideoDetection` + `VideoFrameEmbedding` tables; cross-incident reverse phash lookup; `/search` image-upload reverse-search page; cross-incident exact-hash duplicate detection; live crop / region search with `f` shortcut and toolbar button on Mark mode, routed through the host vision worker's `127.0.0.1:8765/embed-image` endpoint so the backend image stays lean; reframed People & Things as the **Types** tab in Browse (default cosine 0.50 for type-level matching); audio cross-correlation sync candidates surfaced from SyncReview; **WorkspaceLayout** v3 shell with five mode tabs (Browse / Mark / Sync / Compose / Deliver), threshold chip, autosave indicator, multi-angle dock, and persistent **WorkersBanner** that names missing required workers and the exact command to start them.
- ✅ **Cross-camera scene-match: phash → DINOv2**: scene-match service rewritten to do all-pairs cosine over `VideoFrameEmbedding` instead of Hamming over `VideoPhash` because phash's DCT is not viewpoint-invariant — same scene shot from two cameras at different angles was silently missing. Threshold semantics flipped (cosine 0..1, higher = stronger; default 0.85). `SceneMatchPair.distance` → `SceneMatchPair.similarity`. The threshold chip in the workspace header is now conditionally rendered (Browse Timeline/Scenes, Mark, Compose only) since other modes don't consume scene matches.

## Outstanding work

- **Mesh-based waveform geometry (deferred performance upgrade).** The
  current waveform path uses `Graphics.rect` per pixel column — Pixi v8
  batches them into one drawcall, which is fine in practice. If the 10 ms
  tier measurably janks on a long fixture, swap to a custom `Mesh` with a
  `Float32Array` vertex buffer of length `width × 4`, updated via
  `buffer.update()` on viewport change.

Other deferred items called out in the plan but not blocking the MVP:

- Retry-from-UI for failed jobs. `POST /api/_diag/jobs/{id}/requeue` ships, but no button in the per-video ingest strip — investigators have to call the endpoint directly.
- Worker-side HTTP for the `/api/_diag/processes` and `/api/_diag/videos/{id}/probe` diag endpoints — backend can't see the worker's process list or run ffprobe (CLAUDE.md hard rule), so these would need a small worker HTTP helper. Skipped in MVP.
- Smooth reverse playback at fractional speeds; `J` currently steps backward one frame at a time.
- The scene-match service is brute-force all-pairs O(n²) over `VideoFrameEmbedding` rows via NumPy BLAS gemm: per video pair, `(n_a × dim) @ (dim × n_b)` cosine. Fine at current scale (≤600 embeddings/video × 384 dims, a few dozen videos/incident — sub-second on Apple Silicon); revisit with an LSH/HNSW index if incidents start carrying hundreds of long videos.
- The host vision worker is single-flight on `/embed-image` queries (one model, serial inference). At one user this is fine; if multiple incident reviewers ever query concurrently, a small queue would prevent head-of-line blocking.

Items surfaced from prior session transcripts that were discussed but never built — kept here so the next pass doesn't re-discover them:

- **Wall-clock master timeline + burned-in timestamp OCR.** A new `wall_clock` ingest job that scans a configurable corner region of each frame, parses the timestamp, and lays a real wall-clock axis on the Browse-mode MasterTimeline. Highest single-feature value if the tool ever pivots to surveillance / CCTV cases. No `wall_clock` job kind, OCR module, or wall-clock model column exists today.
- **Player DetectionOverlay.** Draw the per-frame `VideoDetection` boxes as a transparent overlay on top of `<video>` so investigators can click a person / vehicle directly to assign them to a Type. Was scoped against phase 8 alongside the multi-mode `Shift+F` work; the search piece shipped, the overlay didn't. `DetectionOverlay` doesn't exist anywhere in the repo.
- **Audio-sync candidates UI.** Backend `/api/incidents/{id}/audio-sync-candidates` endpoint and the `useAudioSyncCandidates` hook are in [frontend/src/lib/queries.ts](frontend/src/lib/queries.ts), but no page imports the hook. Plan was to feed candidates into a SnapBanner-style "create sync group from audio" workflow on SyncReview.
- **PDF / CSV / EDL case-report exports.** Premiere XML is the only export today (`backend/app/export/premiere_xml.py`). Investigator-facing PDF reports and EDL output for non-Premiere NLEs were called out as a clean addition once the visual-signatures work was in.
- **Chain of custody / locked markers / audit log.** Solo-investigator tool today, so this was deferred. Required if the tool is shared across colleagues OR if exports need to be admissible as evidence. Markers and identities have a `locked` flag; there's no per-action audit-log table.
- **Marker.category referential integrity.** `Marker.category` is a free-form `String(64)` ([common/video_explorer_common/db/models.py:247](common/video_explorer_common/db/models.py:247)) with no FK to `MarkerCategory.slug`. A delete-time guard exists but create-time validation does not, so a typo in a category slug silently passes through and the marker renders with the default colour. Flagged Medium severity in the production-readiness review.
- **Multi-encoder vision ensemble (DINOv2 + OSNet).** Combining the current DINOv2 encoder with a person-re-ID-specific model (OSNet) typically gains 5–10% on cross-camera person re-ID, at 2× compute and 2× storage. Explicitly deferred until the user's actual footage shows the single-encoder path is insufficient.

## Working style

- **Ask before architectural changes.** New container, new dependency category, new top-level data model — chat first.
- **Small dependencies are fine, large ones aren't.** Adding `mp4box.js`, `wavesurfer.js`, `pixijs`, `zustand` — fine. Adding a state machine framework, a DI container, a CMS — ask.
- **Match existing patterns.** If routes use one style, new routes use the same style. Don't refactor on the side while adding a feature.
- **When something is hard, say so.** VFR video, frame accuracy across codecs, WebGL perf — these have real subtleties. Flag them rather than papering over.
- **No silent error swallowing.** Especially in the ingest pipeline. A failed job stays `failed` with the error recorded.
- **Tests for the math.** Frame/time, zoom, hit-testing, XML frame numbers. These bite later if wrong.

## Common commands

```
docker compose up --build              # start everything
docker compose logs -f worker          # watch ingest
docker compose exec backend alembic upgrade head
docker compose exec backend pytest
docker compose exec frontend npm run test

make diag-health                       # /api/_diag/health/full | jq
make diag-jobs                         # 20 most recent jobs
make logs-worker                       # JSON logs, pipe through jq

# Optional: host-side videotoolbox proxy worker (Apple Silicon).
# Pair with PROXY_MAX_CONCURRENCY=0 in .env so the container's proxy pool
# stays empty. See "Hardware acceleration on macOS" above.
make proxy-worker                      # foreground; Ctrl-C to stop
make install-proxy-launchd             # background; starts at login
make uninstall-proxy-launchd           # remove the launchd job

# Host vision worker (Apple Silicon). Required for visual-search queries
# unless you put torch into the backend image. See "Vision acceleration".
make install-vision-worker             # one-time: venv + DINOv2/YOLO weights
make vision-worker                     # foreground
launchctl start com.video-explorer.vision-worker   # background (after install)
make uninstall-vision-worker

make user-guide                        # render docs/user-guide.pdf via WeasyPrint
```

`.env` is required (copy from `.env.example`). Two paths to set:

- `TEST_VIDEOS_DIR` — host directory holding the investigator's source videos (default `./input_videos`); bind-mounted to `/test-videos` in the worker. The container path `/test-videos` and env-var name `TEST_VIDEOS_DIR` are kept for stability; the host directory was renamed from the legacy `test videos` to `input_videos` so the colleague-facing folder doesn't carry a developer-era "test" connotation.
- `HOST_DATA_ROOT` — absolute host path of `./data`; required for Premiere XML to find originals from the host (see [Premiere XML export](#premiere-xml-export)).

### Standalone-vite mode

For fast UI iteration without rebuilding the docker frontend container, run vite directly on the host against the running stack:

```
cd frontend && VITE_STANDALONE=1 npx vite     # serves on :5174 by default
```

`vite.config.ts` proxies `/api`, `/data`, *and* `/proxy-data` to the docker stack on `:80` when `VITE_STANDALONE=1`. The `/proxy-data` proxy is mandatory — without it, video URLs fall through to the SPA HTML fallback and the browser tries to demux HTML as MP4 (`DEMUXER_ERROR_COULD_NOT_OPEN`).

## End-user docs

There's an investigator-facing PDF guide at [docs/user-guide.pdf](docs/user-guide.pdf), built from the Markdown / figures / screenshots tree under [docs/user-guide/](docs/user-guide/) by `make user-guide` (WeasyPrint via pipx, auto-installed by [docs/user-guide/build.sh](docs/user-guide/build.sh)). This is reference material the user gives to colleagues — don't edit CLAUDE.md or in-code docs to substitute for it.
