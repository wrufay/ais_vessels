# Pipeline

Standalone ingestion/conversion scripts. Not part of the request/response
path — run manually or via cron. See [DEVELOPMENT.md](../DEVELOPMENT.md)
for the shared docstring convention and resumability pattern these follow.

## Scripts

- **`ingest_csv.py`** — bulk-loads decoded AIS CSVs (exactEarth satellite,
  CCG terrestrial) into `ais_positions`/`vessels`. The main/original
  ingestion path.
- **`ingest_ccg_streaming.py`** — pulls CCG's live terrestrial AIS feed
  (NetCDF, continuously growing) into the same tables. Runs via cron every
  5 minutes:
  ```
  */5 * * * * cd <repo> && venv/bin/python3 pipeline/ingest_ccg_streaming.py >> pipeline/ccg_ingest.log 2>&1
  ```
- **`noise_to_geotiff.py`** — converts the ocean noise model's daily
  NetCDFs into GeoTIFFs the backend serves as map overlays. Slow (sshfs
  network reads, ~2h for a full combo) — run in tmux/background.
- **`make_bathymetry_tiles.py`** — makes zoom 11–12 map tiles from the
  seabed depth files in `/home/shared/bathymetry`, to fill the zoom levels
  Esri's Ocean basemap doesn't have offshore. Output goes to `bathy_tiles/`
  (gitignored).
- **`sound_model_runner.py`** — runs the sound propagation model
  (`/tank/projects/csrf/soundpropagation_app/codes/run_model.py`) for the
  app's noise-impact Scenario tab, up to 2 runs at once, each under a
  12 GB memory cap (a run peaks at about 3 GB on the shelf, about
  8.2 GB at Sydney Bight).
  The backend queues jobs in `/home/shared/soundModelRuns/queue/`; full
  runs go to `/tank/projects/csrf/soundpropagation_app/app_runs/`, and the
  results the app reads are copied to `/home/shared/soundModelRuns/`
  (snap docker can't see `/tank`). Must keep running for new runs to
  happen, e.g. in tmux. One-time setup, then start:
  ```
  mkdir -p /home/shared/soundModelRuns/queue /tank/projects/csrf/soundpropagation_app/app_runs
  tmux new -d -s soundmodel 'cd <repo> && python3 pipeline/sound_model_runner.py 2>&1 | tee -a /home/shared/soundModelRuns/runner.log'
  ```
  The backend container needs `/home/shared/soundModelRuns` mounted
  read-write at the same path (see `docker-compose.yml`).
  About once an hour it deletes runs (both copies) whose zones nobody has
  shown or downloaded for 90 days, except each preset site's own run, and failed
  runs 7 days after they failed. Change with `--keep-days` and
  `--keep-failed-days` (0 = never).

## Output

`noise_data/` — GeoTIFFs produced by `noise_to_geotiff.py`, one subfolder
per (variable, frequency, depth) combo. Deliberately git-tracked (see
DEVELOPMENT.md's "known gotchas").

## To review

- *(nothing flagged right now — this section is where "is this script still
  needed" questions should get tracked as they come up, rather than
  scattered across chat history)*
