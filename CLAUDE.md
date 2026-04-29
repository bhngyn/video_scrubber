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
                ├── thumbs_5f.jpg
                ├── thumbs_5f.json
                └── motion.json
```

`<video_id>` is a UUID, not the filename. Filenames can collide; UUIDs don't.

## Data model

- **Incident** — `id`, `name`, `case_number`, `created_at`, `investigator`, `notes`
- **Video** — `id`, `incident_id`, `original_path`, `original_filename`, `original_hash` (sha256), `fps`, `duration_seconds`, `frame_count`, `width`, `height`, `codec`, `audio_codec`, `created_at`
- **ProcessingJob** — `id`, `video_id`, `kind` (`hash` | `probe` | `proxy` | `waveform_10ms` | `waveform_100ms` | `waveform_1s` | `thumbs_1s` | `thumbs_5f` | `motion`), `status` (`pending` | `processing` | `ready` | `failed`), `progress` (0-100), `error`, `started_at`, `finished_at`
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

- **WebGL via PixiJS**, not DOM, not 2D canvas. Required for smooth zoom across multiple stacked lanes.
- **Virtualize aggressively.** Render only what's in the viewport at the current zoom level.
- **Decouple playhead from React.** Playhead position lives in a Zustand store (or a ref) and is read directly by the renderer each frame. React re-renders only when markers, selection, zoom, or video change — never on playhead movement.
- **Multi-resolution data.** Pick the right waveform/thumbnail resolution for the current zoom; swap when crossing thresholds.

If the WebGL timeline is being introduced for the first time, build a 2D canvas version first to validate interactions, then port. Don't try to land both interaction design and WebGL in one pass.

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

REST, resource-oriented:

- `GET/POST /incidents`, `GET/PATCH/DELETE /incidents/{id}`
- `GET/POST /incidents/{id}/videos`, `GET/PATCH/DELETE /videos/{id}`
- `GET /videos/{id}/jobs` — processing status
- `GET/POST /videos/{id}/markers`, `PATCH/DELETE /markers/{id}`
- `GET/POST /incidents/{id}/sync-groups`, etc.
- `GET /incidents/{id}/export.xml` — Premiere XML

Status updates use Server-Sent Events at `GET /videos/{id}/jobs/stream` so the frontend doesn't poll.

## Premiere XML export

Adobe Premiere accepts the legacy Final Cut Pro 7 XML format. Build a generator module (`backend/app/export/premiere_xml.py`), don't template strings.

- Each video → `<clipitem>` with frame-based `<in>`/`<out>` referencing the original (not the proxy)
- Each marker → `<marker>` element inside the clipitem, with `<in>` and `<out>` in frames
- Sync groups → a `<sequence>` with stacked video tracks, offsets applied per clipitem
- Use the original's framerate in the rate element, not the proxy's (they should match anyway, but be explicit)

The export references **original** file paths. The investigator opens the XML in Premiere with the originals available; proxies are an internal implementation detail.

## Testing

- **Backend**: pytest, async. Test the ingest pipeline with small fixture videos. Test XML export against a golden file.
- **Frontend**: Vitest for logic (timeline math, frame/time conversions, marker operations). Playwright for the player and timeline interactions.
- **Critical math has unit tests.** Frame ↔ time conversions, zoom transforms, marker hit-testing. These are the things that, when wrong, cause silent data corruption.

Test fixtures live in `tests/fixtures/`. The user will provide a set of test videos — do not commit them; reference them via a `TEST_VIDEOS_DIR` env var.

## Phase plan

The project builds in phases. Don't skip ahead.

- **Phase 1**: Docker scaffold, four containers, incident CRUD, incident list and detail pages, no video features yet.
- **Phase 2**: Ingest pipeline. Upload, hash, probe, all derived assets, worker, job status SSE, basic ingest UI.
- **Phase 3a**: Player + 2D canvas timeline + thumbnail strip + waveform + frame-stepping. No markers yet.
- **Phase 3b**: Markers (point and segment), side panel, keyboard shortcuts.
- **Phase 3c**: Motion track, multi-resolution thumbnails/waveforms, port timeline to WebGL.
- **Phase 4**: Multi-video sync timeline.
- **Phase 5**: Premiere XML export.

Each phase ends with the app running end-to-end and the user verifying. Don't combine phases.

## Working style

- **Ask before architectural changes.** New container, new dependency category, new top-level data model — chat first.
- **Small dependencies are fine, large ones aren't.** Adding `mp4box.js`, `wavesurfer.js`, `pixijs`, `zustand` — fine. Adding a state machine framework, a DI container, a CMS — ask.
- **Match existing patterns.** If routes use one style, new routes use the same style. Don't refactor on the side while adding a feature.
- **When something is hard, say so.** VFR video, frame accuracy across codecs, WebGL perf — these have real subtleties. Flag them rather than papering over.
- **No silent error swallowing.** Especially in the ingest pipeline. A failed job stays `failed` with the error recorded.
- **Tests for the math.** Frame/time, zoom, hit-testing, XML frame numbers. These bite later if wrong.

## Common commands

```
docker compose up --build         # start everything
docker compose logs -f worker     # watch ingest
docker compose exec backend alembic upgrade head
docker compose exec backend pytest
docker compose exec frontend npm run test
```

Test videos go in a host directory bind-mounted to `/test-videos` inside the worker. Set `TEST_VIDEOS_DIR` in `.env`.