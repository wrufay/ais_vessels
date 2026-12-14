# Pipeline

Scripts that run outside the web app: loading data, converting files, and
running the sound model. Each script's docstring has its **Input / Output /
Commands to run**. All are safe to stop and run again: they skip what is
already done.

Python packages: `pip install -r pipeline/requirements.txt` into a venv
(the live folder has one at `/home/shared/vessel-tracks/venv`). The
database scripts use `DATABASE_URL`, default
`postgresql://postgres:postgres@localhost:5432/ais` (the live db).

## Scripts

- **`ingest_ccg_streaming.py`**: loads CCG's shore-station AIS feed
  (NetCDF files that keep growing) into `ais_positions` / `vessels`. A
  cron job on the server runs it regularly. Each run prints one "Done."
  line. A file it can't open yet is skipped and tried again next run.
- **`ingest_csv.py`**: loads decoded AIS CSV files (exactEarth satellite or
  CCG) into the same tables. Run by hand when new files arrive; check the
  `source` tag afterwards (see DATA.md).
- **`noise_to_geotiff.py`**: turns the ocean noise model's daily NetCDFs
  into the GeoTIFFs the Layers panel shows. Slow (about 2 h per
  frequency/depth combo over sshfs): run in tmux.
  `run_combined_noise_all_combos.sh`, `run_vessel_noise_all_combos.sh` and
  `run_wind_noise_all_combos.sh` loop over every combo. See
  [noise_dev.md](noise_dev.md).
- **`make_bathymetry_tiles.py`**: makes zoom 11-12 seabed tiles from
  `/home/shared/bathymetry`, to fill zoom levels Esri's Ocean basemap
  lacks offshore. Output `bathy_tiles/` (gitignored; the live folder has
  them). Run once; only again if the depth files change.
- **`sound_model_runner.py`**: runs the sound propagation model for the
  Impacts panel. The backend drops job files in
  `/home/shared/soundModelRuns/queue/`; this script, on the host, runs up
  to 2 at once (12 GB memory cap each), keeps full runs in
  `/tank/projects/csrf/soundpropagation_app/app_runs/`, and copies the
  results the site reads to `/home/shared/soundModelRuns/`. About once an
  hour it deletes runs nobody used for 90 days (never a preset site's own
  run) and failed runs after 7 days. Must keep running: how to start it is
  in DEPLOYMENT.md. Uses only the standard library.

## Output folders (gitignored, except a sample of noise_data)

- `noise_data/`: GeoTIFFs, one subfolder per variable/frequency/depth.
- `bathy_tiles/`: seabed tiles.
- `bathymetry/`: optional local copy of the depth files for a test
  backend that can't see `/home/shared/bathymetry`.
- `*.log`: script logs.
