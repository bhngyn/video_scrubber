# CLAUDE.md

Guidance for Claude Code when working in this repo.

## What this is

A self-hosted video investigation tool. Investigators create **incidents**, ingest videos into them, **explore** the footage with NLE-style controls (timeline, waveform, motion track, frame-stepping), mark **points and segments** of interest, and **export** the result as Adobe Premiere XML.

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
- **worker** — Python container with ffmpeg installed. Pulls jobs from the database, runs ingest pipeline. Internal concurrency via asyncio semaphore (default `min(CPU_COUNT // 2, 3)`, env-configurable).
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
                └── motion.json
```

`<video_id>` is a UUID, not the filename. Filenames can collide; UUIDs don't.

## Data model

- **Incident** — `id`, `name`, `case_number`, `created_at`, `investigator`, `notes`
- **Video** — `id`, `incident_id`, `original_path`, `original_filename`, `original_hash` (sha256), `fps`, `r_frame_rate`, `avg_frame_rate`, `duration_seconds`, `frame_count`, `width`, `height`, `codec`, `audio_codec`, `created_at`. `fps` is canonical (CFR-coerced); `r_frame_rate` and `avg_frame_rate` are stored verbatim from ffprobe so VFR sources can be recognised after the fact.
- **ProcessingJob** — `id`, `video_id`, `kind` (`hash` | `probe` | `proxy` | `waveform_10ms` | `waveform_100ms` | `waveform_1s` | `thumbs_1s` | `thumbs_5f` | `motion`), `status` (`pending` | `processing` | `ready` | `failed`), `progress` (0-100), `error`, `attempts`, `worker_id`, `claimed_at`, `started_at`, `finished_at`, `created_at`. Claims are atomic via `UPDATE ... RETURNING`; the worker's startup reconciler resets stale `processing` rows so a crashed worker can't leak hung jobs.
- **Marker** — `id`, `video_id`, `kind` (`point` | `segment`), `start_frame`, `start_seconds`, `end_frame` (null for points), `end_seconds` (null for points), `label`, `description`, `category`, `color`, `created_at`, `created_by`
- **SyncGroup** — `id`, `incident_id`, `name` — for the multi-video synchronized timeline
- **SyncMember** — `id`, `sync_group_id`, `video_id`, `offset_frames` — per-video offset relative to group t=0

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

The frontend reads job status per-video and progressively reveals features. Don't gate the whole video on all jobs being ready.

### Proxy ffmpeg recipe

```
ffmpeg -i <original> \
  -c:v libx264 -profile:v main -preset fast \
  -crf 23 -g 1 -keyint_min 1 \
  -vf "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease" \
  -c:a aac -b:a 128k \
  -vsync cfr \
  -movflags +faststart \
  <derived>/proxy.mp4
```

`-vsync cfr` handles VFR sources (some body cams) by converting to constant framerate. Without it, frame-accurate seeking drifts.

### Waveform peaks format

Binary, little-endian, interleaved min/max int16 pairs. One pair per bucket. Header: `magic(4) version(uint8) channels(uint8) sample_rate(uint32) bucket_size_samples(uint32) num_buckets(uint32)`. Document the format in `backend/app/ingest/waveform.py` — the frontend parser must match exactly.

## Frontend

React + TypeScript + Vite. The timeline component is the heart of the app.

### Timeline rendering

The current renderer is **hand-rolled 2D canvas**, two stacked layers in
`frontend/src/timeline/Timeline.tsx`:

- *static layer* — ruler + thumbs + waveform + motion + markers; redraws only
  on viewport / asset / marker / size change.
- *overlay layer* — playhead; redraws every animation frame from the Zustand
  store directly, so React never re-renders to move the playhead.

WebGL/PixiJS is **the planned upgrade path**, not the current state — see
[Outstanding work](#outstanding-work). The principles below remain load-bearing
either way:

- **Decouple playhead from React.** Playhead position lives in a Zustand store
  read directly by the renderer each frame. React re-renders only when
  markers, selection, zoom, or video change — never on playhead movement.
- **Virtualize aggressively.** Render only what's in the viewport at the
  current zoom level.
- **Multi-resolution data.** `pickThumbsTier` / `pickWaveformTier` in
  `Timeline.tsx` swap between `1s ↔ 5f` thumbs and `1s ↔ 100ms ↔ 10ms`
  waveforms based on `framesPerPixel`. The adjacent finer tier is always
  preloaded so swap is flicker-free.

### Player

- HTML5 `<video>` element pointed at the proxy via nginx
- Frame stepping via `requestVideoFrameCallback`, not `currentTime` arithmetic
- Speed control: 0.25x, 0.5x, 1x, 2x, 4x, 8x, 16x with `preservesPitch = true`
- J/K/L transport (J reverse, K pause, L forward, repeat for faster)
- `,` and `.` for frame back/forward
- Arrow keys for ±1s, shift+arrow for ±10s
- `M` drops point marker, `I`/`O` set in/out for segment marker
- `?` opens shortcut overlay

### State

- **Server state**: TanStack Query against the FastAPI backend.
- **Client state**: Zustand. Playhead, zoom, selection, hover state. Keep stores small and focused.
- **Don't put playhead in Query or React state.** It moves at 60Hz.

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
- `GET /incidents/{id}/export.xml` — Premiere XML download

Status updates use Server-Sent Events at `GET /videos/{id}/jobs/stream` so the frontend doesn't poll. The handler polls the DB at 250 ms while at least one client is connected; heartbeats every 15 s.

A **diagnostic API** lives under `/api/_diag/*` (gated by `ENABLE_DIAGNOSTICS`, default on). Endpoints worth knowing about: `health/full`, `config`, `jobs` (filterable + log tail per job), `jobs/{id}/requeue` (mutating; resets `failed`/`processing` jobs to `pending`), `videos/{id}/files` (expected vs. actual derived assets on disk), `sse/recent`, `incidents/{id}/export-preview` (XML without download). Treat these as load-bearing for debugging the running stack — they exist precisely so we don't write ad-hoc scripts.

Structured JSON logs go to stdout (filterable with `jq`) and to `data/logs/{backend,worker}.log`. Per-job ffmpeg stderr is captured to `data/logs/jobs/<job_id>.log` and surfaced via `GET /api/_diag/jobs/{id}`.

## Premiere XML export

Adobe Premiere accepts the legacy Final Cut Pro 7 XML format. Build a generator module (`backend/app/export/premiere_xml.py`), don't template strings.

- Each video → `<clipitem>` with frame-based `<in>`/`<out>` referencing the original (not the proxy)
- Each marker → `<marker>` element inside the clipitem, with `<in>` and `<out>` in frames
- Sync groups → a `<sequence>` with stacked video tracks, offsets applied per clipitem
- Use the original's framerate in the rate element, not the proxy's (they should match anyway, but be explicit)

The export references **original** file paths. The investigator opens the XML in Premiere on the host with the originals available; proxies are an internal implementation detail.

`<pathurl>` must reflect the **host** filesystem path, not the container's `/data/...` mount. The `HOST_DATA_ROOT` env var is the host's absolute path of the data directory; the export rewrites container paths through it. If a future contributor sees `pathurl` starting with `/data/` they've forgotten to set `HOST_DATA_ROOT`.

## Testing

- **Backend**: pytest, async. Test the ingest pipeline with small fixture videos. Test XML export against a golden file.
- **Frontend**: Vitest for logic (timeline math, frame/time conversions, marker operations). Playwright for the player and timeline interactions.
- **Critical math has unit tests.** Frame ↔ time conversions, zoom transforms, marker hit-testing. These are the things that, when wrong, cause silent data corruption.

Test fixtures live in `tests/fixtures/`. The user will provide a set of test videos — do not commit them; reference them via a `TEST_VIDEOS_DIR` env var.

## Phase plan

Phases 1–5 from the original roadmap are implemented. The one explicit
deferral is the WebGL port from phase 3c — see [Outstanding work](#outstanding-work)
below.

- ✅ **Phase 1**: Docker scaffold (four containers), incident CRUD, list + detail UI.
- ✅ **Phase 2**: Ingest pipeline — upload + dev path-ingest, hash, probe, all derived assets, worker with bounded concurrency, job-status SSE.
- ✅ **Phase 3a**: Player (HTML5 `<video>` + `requestVideoFrameCallback`), 2D-canvas timeline (ruler / thumbs / waveform / playhead), J/K/L transport.
- ✅ **Phase 3b**: Point and segment markers, side panel, edit panel, keyboard shortcuts.
- ✅ **Phase 3c (partial)**: Motion lane, multi-resolution thumb / waveform tier swap. **WebGL port deferred.**
- ✅ **Phase 4**: Multi-video sync mechanics — `SyncGroup` / `SyncMember`, per-lane `offset_frames`, shared playhead. (User-side validation deferred until purpose-built sync test data exists.)
- ✅ **Phase 5**: Premiere XML export — typed-dataclass FCP7 generator, golden-file test, host-path rewrite via `HOST_DATA_ROOT` so Premiere finds the originals.

## Outstanding work

- **WebGL/PixiJS port of the timeline** (originally phase 3c). The current
  renderer is hand-rolled 2D canvas across two stacked layers (a static
  layer for ruler + thumbs + waveform + motion + markers, an overlay layer
  that redraws the playhead at 60 Hz). It's adequate for the fixtures we have
  but will get jittery on long timelines once markers + multiple lanes pile up.
  Notes for the port:
  - Re-use the lane heights and tier-swap logic from `frontend/src/timeline/Timeline.tsx`; only the draw paths change.
  - Keep the ref-based playhead store; never put the playhead in React state or TanStack Query.
  - Build behind a feature flag and ship A/B against the existing 2D canvas before deleting the old code.
  - The Vitest suite for `waveform.ts` and `frames.ts` is renderer-agnostic; both must continue to pass.

Other deferred items called out in the plan but not blocking the MVP:

- Modal `?` shortcut overlay (status-strip hint ships in its place).
- Retry-from-UI for failed jobs (`POST /api/_diag/jobs/{id}/requeue` ships).
- Marker-category admin UI (palette is the hardcoded 8-slot set in `frontend/src/lib/types.ts`).
- Worker-side HTTP for the `/api/_diag/processes` and `/api/_diag/videos/{id}/probe` diag endpoints — backend can't see the worker's process list or run ffprobe (CLAUDE.md hard rule), so these would need a small worker HTTP helper. Skipped in MVP.
- Smooth reverse playback at fractional speeds; `J` currently steps backward one frame at a time.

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
```

`.env` is required (copy from `.env.example`). Two paths to set:

- `TEST_VIDEOS_DIR` — host directory holding the investigator's source videos; bind-mounted to `/test-videos` in the worker.
- `HOST_DATA_ROOT` — absolute host path of `./data`; required for Premiere XML to find originals from the host (see [Premiere XML export](#premiere-xml-export)).
