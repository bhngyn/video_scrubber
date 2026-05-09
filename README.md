# Video Explorer

Self-hosted video investigation tool. See [CLAUDE.md](CLAUDE.md) for the full
spec; an investigator-facing PDF walkthrough renders locally via
[`make user-guide`](#end-user-pdf-guide) (the rendered PDFs are not committed —
the HTML sources under `docs/` are).

An investigator creates **incidents**, ingests videos into them (originals are
hashed before anything else and are never modified), then moves through five
workspace modes — **Browse** the footage at incident scale, **Mark** points
and segments inside individual videos, **Sync** multiple cameras of the same
moment to a shared timeline, **Compose** a multi-track sequence from those
clips, and **Deliver** the result as Adobe Premiere XML pointing at the
original files.

The tool is local-only by design: no auth, no telemetry, no network calls
during ingest or playback. Originals are evidence and are protected by a hard
`:ro` mount on the worker.

## Quickstart

```bash
cp .env.example .env
# Edit TEST_VIDEOS_DIR (host path holding your sources) and HOST_DATA_ROOT
# (absolute host path of ./data — Premiere XML uses it to find originals).
docker compose up --build
```

Visit <http://localhost:7777>. The compose stack binds `127.0.0.1` only — no
auth ships with the tool, and it is not safe to expose beyond localhost.

Accepted source formats: `.mp4`, `.mov`, `.m4v`, `.mkv`, `.webm`, `.avi`,
`.mts`. The upload endpoint ffprobes incoming files before copying them
into `data/originals/` and rejects with detail if probing fails.

To render the investigator-facing PDF guide for colleagues:

```bash
make user-guide        # writes docs/user-guide.pdf via WeasyPrint (auto-installed)
```

## Capabilities

The workspace shell ([`WorkspaceLayout`](frontend/src/components/workspace/WorkspaceLayout.tsx))
splits each incident into five modes. State persists per-incident (last
opened video / sync group / assembly), so jumping between modes lands you
where you left off.

### Browse — incident-level overview

- **MasterTimeline** plots every video on a shared canvas; hover any lane
  to highlight overlapping moments across cameras.
- **Moments**: cross-camera scene matches collapsed by transitive closure.
  The matching backbone is now **DINOv2 cosine similarity** over per-frame
  embeddings (replaced the earlier perceptual-hash path because pHash is
  not viewpoint-invariant — same scene from two angles was being missed).
  One-click promote a moment to a Sync group with computed offsets.
- **Repeated segments**: within-clip and cross-clip duplicate runs from
  the same camera (a body-cam revisiting the same scene, or two clips of
  the same recording). Powered by the existing pHash index via
  `GET /api/incidents/{id}/repeated-segments?threshold=<0-64>&min_segment_seconds=<0-600>`
  (default Hamming threshold 8, min segment 10 s). Distinct from Moments,
  which surfaces the *same instant* across *different* cameras.
- **Markers** tab is a flat sortable table of every marker in the incident.
- **Types** tab clusters detections (DINOv2, default cosine 0.50) into
  visual categories — "all police uniforms", "all blue sedans" — using
  the Identity model under the hood. Tighten the threshold to split a
  type into individual people.

### Mark — single-video review

- HTML5 `<video>` against an all-intra H.264 proxy, frame-stepped via
  `requestVideoFrameCallback` for true frame accuracy on VFR sources.
- J/K/L transport with cycling speeds (0.25× → 16×, pitch-preserved),
  `,` / `.` for ±1 frame, arrows for ±1 s, shift+arrow for ±10 s.
- WebGL/PixiJS timeline with multi-resolution thumbnails (1 s ↔ 5 f) and
  waveforms (1 s ↔ 100 ms ↔ 10 ms) that swap tier based on zoom.
- Point markers (`M`) and segment markers (`I` / `O`); marker categories
  are user-editable from the **Settings** page (slug, label, colour, icon).
- `f` opens the **CropSelector** — drag a rectangle on the current frame
  and the backend runs region-based DINOv2 search across the incident.
- `Shift+F` opens reverse search across the whole library (full-frame
  pHash + DINOv2 embedding).
- `?` opens the shortcut overlay.

### Sync — multi-camera alignment

- Vertical split: a **live preview row** at the top (one tile per member,
  driven by the shared playhead with each member's offset applied) and a
  **multi-lane timeline** below.
- **Click-click snap workflow**: click a marker on the reference lane,
  then a marker on another lane, hit Enter. The proposed offset is
  computed in [`syncMath.ts`](frontend/src/components/sync/syncMath.ts)
  and committed atomically.
- Audio cross-correlation candidates available via
  `GET /api/incidents/{id}/audio-sync-candidates` (UI surface still
  pending — listed in CLAUDE.md "Outstanding work").

### Compose — assembly editor

- The Compose tab is **always enabled**. With no assembly selected, it
  lands on a **ComposeIndex** page that leads with "composing is
  optional — you can skip straight to Deliver" and offers three quick
  starts: draft from every segment marker in the incident, draft from
  the top matching scene (highest witness count), or empty assembly.
- Three-pane editor (source clips palette | multi-track timeline |
  selected-clip details).
- Drag clips between tracks, trim ends, reorder. Same-track overlap is
  rejected by the server (HTTP 409); the frontend reverts.
- Below the timeline, a frame-accurate sprite strip previews every clip
  at the current playhead.
- Each Assembly exports as one Premiere `<sequence>`.

### Deliver — export

- Pre-flight validator surfaces dangling references, missing originals,
  and any incident-level problems before export.
- Two download endpoints:
  - `GET /api/incidents/{id}/export.xml` — incident-wide.
  - `GET /api/assemblies/{id}/export.xml` — single assembly only.
- XML is FCP7-format (which Premiere accepts). Frame-based `<in>`/`<out>`
  reference **original** files via `<pathurl>` rewritten through
  `HOST_DATA_ROOT`, so Premiere on the host finds them — proxies are an
  internal implementation detail.

### Cross-cutting

- **Command palette** (`Cmd/Ctrl+K`): jump to any video, sync group,
  assembly, or moment.
- **Multi-angle player**: from any moment, open up to 4 cameras
  simultaneously; the leader's `requestVideoFrameCallback` re-syncs any
  follower whose drift exceeds 3 frames.
- **WorkersBanner**: persistent indicator that names any required worker
  that isn't running, with a copy-pasteable command to start it.
- **Bulk test-video ingest**: tree view of `TEST_VIDEOS_DIR` with
  per-folder tri-state checkboxes; registers up to 4 in flight in
  parallel without one-EventSource-per-row connection ceiling.
- **Multiplexed SSE**: a single `EventSource` per incident
  (`/api/incidents/{id}/jobs/stream`) drives every video's job-status
  display. Browsers cap concurrent SSE at ~6 per origin, so the per-row
  pattern would have ceilinged on incidents with many videos.

## Optional acceleration on macOS

The container's libx264 + CPU-torch path works everywhere. On Apple
Silicon, two host-side workers can drop in for significant speedup. Both
are **strictly optional** — the container path remains the default.

- **Proxy host worker** (`scripts/proxy_worker_host.py`): claims `proxy`
  jobs and uses `h264_videotoolbox` for ~5–8× faster encodes than
  containerised libx264.
- **Vision host worker** (`scripts/vision_worker_host.py`): handles the
  `vision` ingest job (DINOv2 frame + per-detection embeddings) and live
  visual-search queries on MPS. Keeps torch out of the backend image
  (~500 MB saved) and runs ~5× faster than CPU torch.

To enable:

```bash
brew install ffmpeg

# Set PROXY_MAX_CONCURRENCY=0 in .env so the in-container proxy pool stays
# empty (otherwise both processes race to claim proxy jobs), then:
docker compose up -d worker

make install-proxy-launchd       # background, runs at login
make install-vision-worker       # one-time: venv + DINOv2/YOLO weights
launchctl start com.video-explorer.vision-worker
```

To disable, run the `uninstall-*` Make targets, unset
`PROXY_MAX_CONCURRENCY` in `.env`, and restart the worker container. The
in-container path takes over with zero code changes.

## Architecture

Four containers, orchestrated by `docker compose`:

- **nginx** (`:7777`): serves the frontend and range-streams
  `/data/incidents/*/derived/*`. Originals are explicitly forbidden via HTTP.
- **backend**: FastAPI (async). REST + SSE; never spawns ffmpeg.
- **worker**: ffmpeg + ffprobe. Polls a SQLite job queue. Two pools — an
  *analysis* pool (hash / probe / waveform / thumbs / motion / pHash /
  vision; default `min(CPU_COUNT // 2, 3)`) and a dedicated *proxy* pool
  (default 1). The split keeps the proxy job, which gates playback, off
  the analysis queue. An **inactivity watchdog** kills any ffmpeg
  subprocess whose stderr has been silent for `PROXY_STALL_TIMEOUT_S`
  (default 300 s) and marks the job `failed` cleanly, so a hung encode
  on a malformed source can't park a slot indefinitely. The worker also
  cancels its in-flight job on SIGTERM, so `docker compose down` doesn't
  leave half-encoded proxies behind.
- **frontend**: Vite-built, served by nginx.

SQLite (WAL mode) lives in `./data/incidents.db`; the backend and worker
both open it. `./input_videos/` (gitignored) holds the investigator's
source files and is bind-mounted into the worker as `/test-videos`.

## Storage layout

```
data/
├── incidents.db                  # SQLite (WAL mode, busy_timeout=5000)
├── backups/                      # output of `make backup` (sqlite3 .backup)
├── logs/
│   ├── backend.log               # rotating, 50 MB × 5
│   ├── worker.log
│   └── jobs/<job_id>.log         # per-job ffmpeg stderr, pruned >14d at boot
├── originals/<incident_id>/
│   └── <filename>                # mounted :ro to the worker (CLAUDE.md hard rule 1)
└── incidents/<incident_id>/
    └── derived/<video_id>/
        ├── proxy.mp4             # H.264 main, all-intra, CFR-coerced
        ├── waveform_{1s,100ms,10ms}.bin
        ├── thumbs_{1s,5f}.{jpg,json}
        ├── motion.json
        └── phashes.json
```

## Keyboard

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `J` `K` `L` | Reverse step / pause / forward (cycling speed) |
| `,` `.` | Frame back / forward |
| `←` `→` | ±1 s |
| `Shift+←` `Shift+→` | ±10 s |
| `M` | Drop point marker at playhead |
| `I` `O` | Set in-point / commit segment marker |
| `Delete` `Backspace` | Delete selected marker |
| `f` | Crop search at current frame |
| `Shift+F` | Reverse search across library |
| `Cmd/Ctrl+K` | Command palette |
| `?` | Shortcut help overlay |
| `Esc` | Deselect / cancel pending in-point / dismiss overlay |

## End-user PDF guide

Three WeasyPrint-rendered guides live under `docs/`. The HTML sources are
in the repo; the rendered PDFs are gitignored — render them locally with:

```bash
make user-guide                    # docs/user-guide.pdf — investigator walkthrough
make project-brief                 # docs/project-brief.pdf — non-technical overview
bash docs/launcher-guide/build.sh  # docs/launcher-guide.pdf — machine setup
make docs                          # user-guide + project-brief together
```

Each `build.sh` auto-installs WeasyPrint via pipx if it isn't already
present.

## Diagnostic API

Gated by `ENABLE_DIAGNOSTICS=1`. **Off** in the production defaults
(the bundled distribution's `.env`); the repo's `.env.example` enables
it for local development. Live under `/api/_diag/*`. Useful when working
at one remove from the running stack.

```bash
make diag-health         # full health snapshot: DB pragmas, paths, ffmpeg, counts
make diag-config         # resolved settings
make diag-jobs           # 20 most recent jobs

curl -s http://localhost:7777/api/_diag/jobs/12 | jq           # job detail + log tail
curl -s http://localhost:7777/api/_diag/videos/<id>/files | jq # what derived assets exist
curl -X POST http://localhost:7777/api/_diag/jobs/12/requeue   # re-run a failed job
```

Job status is also pushed via SSE on `/api/videos/{id}/jobs/stream` (one
video) and `/api/incidents/{id}/jobs/stream` (multiplexed across every
video in the incident). Frontend cache shape is identical for both
transports.

Structured JSON logs go to stdout (`docker compose logs -f worker | jq`)
and to `./data/logs/{backend,worker}.log`. Per-job ffmpeg stderr is
captured to `./data/logs/jobs/<job_id>.log`.

## Backup & restore

SQLite WAL means a plain `cp data/incidents.db` produces a corrupt copy
mid-write. Use the `make backup` target — it shells into the backend and
runs the official `sqlite3 .backup` API, the only WAL-safe path:

```bash
make backup                                   # writes data/backups/incidents-<UTC>.db
ls data/backups | tail -5                     # rotate manually; nothing prunes these
```

To restore: stop the stack, replace `data/incidents.db` with the backup,
also delete `data/incidents.db-wal` and `-shm` if they exist, then
`docker compose up`.

## Troubleshooting

- **Stack won't come up / port conflict** — change the `ports:` map in
  `docker-compose.yml`. The default binds `127.0.0.1:7777`.
- **"database is locked"** — usually the worker container died mid-job;
  `docker compose restart worker`. The startup reconciler resets stale
  `processing` rows and (if max-attempts hit) marks them `failed` so the
  queue isn't blocked.
- **A job is stuck in `failed`** — `curl http://localhost:7777/api/_diag/jobs/<id>`
  for the log tail; fix the underlying cause (missing source file, ffmpeg
  error), then `curl -X POST http://localhost:7777/api/_diag/jobs/<id>/requeue`.
  Requires `ENABLE_DIAGNOSTICS=1`. Hung jobs no longer wedge the queue
  permanently — the inactivity watchdog fails them after
  `PROXY_STALL_TIMEOUT_S` (default 5 min) of silent stderr.
- **Upload rejected with "could not probe source"** — the file isn't a
  video the worker can decode. The pre-flight ffprobe sniff catches this
  before anything is copied into `data/originals/`, so nothing is left
  on disk to clean up.
- **Upload rejected with HTTP 413** — not enough free space for the
  declared `Content-Length` plus margin. The free-space precheck refuses
  uploads that wouldn't fit rather than half-writing them.
- **WorkersBanner says vision/proxy worker is missing** — the host
  worker isn't running. Either follow the [optional acceleration](#optional-acceleration-on-macos)
  setup or set `PROXY_MAX_CONCURRENCY` back to a positive value to use
  the in-container path.
- **Visual search returns 503** — `VISION_HOST_QUERY_URL` is set but the
  host vision worker isn't listening. `launchctl start
  com.video-explorer.vision-worker` (after one-time `make install-vision-worker`).
- **Premiere XML opens with every clip "media offline"** — `HOST_DATA_ROOT`
  is unset or wrong in `.env`. Set it to the absolute host path of the
  `data/` directory. Backend now refuses to export with a 409 if it's unset.
- **Worker can't write to originals** — that's intentional. The worker
  mounts `data/originals/` as `:ro` to enforce CLAUDE.md hard rule 1.
- **`DEMUXER_ERROR_COULD_NOT_OPEN` in browser console (standalone vite)**
  — `VITE_STANDALONE=1 vite` needs `/api`, `/data`, **and** `/proxy-data`
  proxied to the docker stack. `vite.config.ts` does this; if you've
  customised it, make sure all three are present.
- **Pre-existing data after upgrade** — migrations
  `0010_originals_top_level` and `0011_marker_category_fk` are the recent
  schema changes. Idempotent. Take a `make backup` first.

## Tests

```bash
docker compose exec backend pytest          # backend (XML golden file, fps/rate, scene-match)
docker compose exec frontend npm run test   # frontend (frame math, sync math, moments)
```

The math that bites silently when wrong has unit-test coverage: frame ↔
time conversions, zoom transforms, marker hit-testing, sync snap math,
moment transitive closure, pipe-line overflow handling for ffmpeg
progress.

## Project status

Phases 1–7 of the original roadmap have shipped (Docker scaffold →
ingest pipeline → player → markers → multi-resolution timeline → sync →
Premiere XML → cross-angle discovery + assembly → DINOv2 visual signatures
+ Workspace v3 shell). The current outstanding-work list lives in
[CLAUDE.md](CLAUDE.md#outstanding-work) and includes wall-clock timestamp
OCR, in-player detection overlay, an audio-sync-candidates UI, and
PDF/CSV/EDL exports.

## License

[MIT](LICENSE).
