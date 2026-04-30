# Video Explorer

Self-hosted video investigation tool. See [CLAUDE.md](CLAUDE.md) for the spec.

An investigator creates **incidents**, ingests videos into them (originals are
hashed before anything else and never modified), reviews footage with NLE-style
controls, marks **points** and **segments** of interest, and exports the result
as Adobe Premiere XML.

## Quickstart

```bash
cp .env.example .env
# Edit TEST_VIDEOS_DIR and HOST_DATA_ROOT to match your machine.
docker compose up --build
```

Visit <http://localhost:666>. The compose stack binds `127.0.0.1` only; this tool
has no auth and is not safe to expose beyond localhost.

## Container layout

- **nginx** (`:666`): serves the frontend and range-streams `/data/incidents/*/derived/*`. Originals are explicitly forbidden via HTTP.
- **backend**: FastAPI (async). REST + SSE; never spawns ffmpeg.
- **worker**: ffmpeg + ffprobe. Polls a SQLite job queue, three concurrent jobs by default.
- **frontend**: Vite dev server, served by nginx.

`./data/` is the backup unit. `./test videos/` (ignored by git) holds the
investigator's source files; bind-mounted into the worker as `/test-videos`.

## Verifying the MVP end-to-end

1. `cp .env.example .env`. `TEST_VIDEOS_DIR` should point at the directory containing your sources; `HOST_DATA_ROOT` should be the absolute host path of `./data` (used by Premiere XML so it can find originals from the host).
2. `docker compose up --build`.
3. Visit <http://localhost:666>.
4. **Create one incident per video** (the natural test flow — the fixtures are from separate incidents).
5. Use **"From /test-videos → Register"** to ingest each fixture instantly (hardlinked, no copy).
6. Watch ingest progress — each video runs nine jobs:
   `hash → probe → proxy → waveform_1s → thumbs_1s → waveform_100ms → waveform_10ms → thumbs_5f → motion`. Live updates via SSE.
7. Open the **22-min Facebook video** (PAL 25 fps) — biggest stress test for timeline scrubbing.
8. Scrub via the timeline; step frame-by-frame with `,` and `.`. Confirm the dual `time / frame` display updates exactly.
9. Open the **VFR Twitter video** (~30 fps with VFR drift). Step frame-by-frame; toughest case for frame accuracy.
10. Open the **NTSC drop-frame** (`burkina censored`, 29.97) and the **23.976 fps** archive. Confirm both play smoothly.
11. Drop a few point markers (`M`) and a segment marker (`I` then `O`). Edit labels and categories in the right rail. Reload — markers persist exactly.
12. Click **Export Premiere XML** on any incident detail page. Open the resulting `.xml` in Adobe Premiere; verify clips, frame ranges, and markers all land correctly against the original files.
13. **Sync groups**: implementation ships, but validation is deferred until purpose-built sync test data is available.

## Keyboard

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `J` `K` `L` | Reverse step / pause / forward (cycling speed) |
| `,` `.` | Frame back / forward |
| `←` `→` | ±1s |
| `Shift+←` `Shift+→` | ±10s |
| `M` | Drop point marker at playhead |
| `I` `O` | Set in-point / commit segment marker |
| `Delete` `Backspace` | Delete selected marker |
| `Esc` | Deselect / cancel pending in-point |

## Diagnostic API

Gated by `ENABLE_DIAGNOSTICS=1` (default). Live under `/api/_diag/*`. Useful when working at one remove from the running stack.

```bash
make diag-health         # full health snapshot: DB pragmas, paths, ffmpeg, counts
make diag-config         # resolved settings
make diag-jobs           # 20 most recent jobs

curl -s http://localhost:666/api/_diag/jobs/12 | jq           # job detail + log tail
curl -s http://localhost:666/api/_diag/videos/<id>/files | jq # what derived assets exist
curl -X POST http://localhost:666/api/_diag/jobs/12/requeue   # re-run a failed job
```

Structured JSON logs go to stdout (`docker compose logs -f worker | jq`) and to
`./data/logs/{backend,worker}.log`. Per-job ffmpeg stderr is captured to
`./data/logs/jobs/<job_id>.log`.

## Storage layout

```
data/
├── incidents.db                  # SQLite (WAL mode, busy_timeout=5000)
├── logs/
│   ├── backend.log
│   ├── worker.log
│   └── jobs/<job_id>.log
└── incidents/<incident_id>/
    ├── originals/<filename>      # never modified, never served via HTTP
    └── derived/<video_id>/
        ├── proxy.mp4             # H.264 main, all-intra, CFR-coerced
        ├── waveform_{1s,100ms,10ms}.bin
        ├── thumbs_{1s,5f}.{jpg,json}
        └── motion.json
```

## Tests

```bash
docker compose exec backend pytest          # backend (XML golden file, fps/rate)
docker compose exec frontend npm run test   # frontend (frame math, waveform parser)
```

## Out of scope (deferred)

WebGL/PixiJS timeline port; auth/users; toast system; modal shortcut overlay;
mobile/responsive layouts; export presets beyond FCP7; backup tooling; undo/redo;
smooth reverse playback at fractional speeds.
