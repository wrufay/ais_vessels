# Data

What the site shows, where each piece comes from, and the quirks a new
person should know. Numbers are as of December 2026.

## AIS (ship positions)

AIS = the radio signal ships send with their position, speed and identity.
One message = one **ping**. Each ship has an **MMSI** (9-digit ID). Real
ships have MMSIs 200000000-799999999; the backend ignores all others
(shore stations, buoys, test IDs).

Database: PostgreSQL 16 with the TimescaleDB extension, database `ais`,
in the `vessel-tracks-db-1` container (about 30 GB, growing about 5 GB a
month while the CCG feed runs). Tables (see `docker/init.sql`):

| Table | One row is | Filled by |
|---|---|---|
| `ais_positions` | one ping: mmsi, time (`received_at`, UTC), lat, lon, speed (knots), course, heading, `source` | `pipeline/ingest_csv.py`, `pipeline/ingest_ccg_streaming.py` |
| `vessels` | one ship: mmsi, name, ship_type (AIS type code), callsign, imo | same scripts; first known name/type is kept |
| `ingestion_log` | one loaded file, with how many rows were read | same scripts (lets them skip or resume files) |
| `feedback` | one message from the Feedback panel | backend |
| `usage_events` | one visit or feature use (anonymous) | backend, live site only |
| `site_texts` | one saved version of the disclaimer or About text | Admin page, Disclaimer tab |
| `disclaimer_resets` | one "ask everyone again" click (time only) | Admin page, Disclaimer tab |

`ais_positions` is a TimescaleDB "hypertable": stored in one chunk per
month, so a query for a few days only reads those months. It has an index
on `received_at` and a unique index on (mmsi, received_at), so the same
ping can't be loaded twice.

Only pings inside the Scotian Shelf box (lon -69 to -55, lat 41 to 47) are
loaded.

### Sources and time periods

| Period | Source tag | What it is | Rows |
|---|---|---|---|
| Dec 2024 - Mar 2025 | `exactEarth` | satellite AIS, CSV files | ~8.3 M |
| Jul - Aug 2025 | `exactEarth` | satellite AIS, CSV files | ~4.5 M |
| Jun 2026 onward | `CCG_terrestrial` | Canadian Coast Guard shore stations | ~37-51 M per month |

So 2026 has about 10 times more rows than 2025. Satellite data has a ping
every 1-2 minutes per ship at best; the CCG shore data has one every few
seconds near the coast, but nothing far offshore. That is why:

- **All traffic** keeps only 1 CCG dot per ship per 2 minutes
  (`main.py`, `get_region_vessels`), or the map lags.
- **Tracks** draws a dashed "no signal" line across gaps over 60 minutes
  when the ship kept moving (it left shore receiver range).
- **Heat map** and the **Analyse** density map show time ships spent per
  area (vessel-hours per km² per day), not ping counts, so the dense CCG
  pings don't count extra (`analysis/plots.py`, `_vessel_density`).

### Where new data comes from

- **CCG feed**: NetCDF files written by CCG's decoder into
  `/mnt/echowind/ccgStreaming/decode_stream` (an sshfs mount). Loaded by a
  cron job. In December 2026 the feed stopped
  around Dec 6, with `Dynamic_CCG_AIS_UTC_Log_2026-12-01.nc` left
  half-written; the script skips it and will load it once it is complete.
- **Satellite CSVs**: loaded by hand with `pipeline/ingest_csv.py` when new
  files arrive (exactEarth / CSA; the 2025 files were on `/mnt/csa_ais_2025`).

### Known data issues

- Some ships have no name or ship type in `vessels` (shown as "unknown").
- **There are no database backups.** See CONCERN.md.

### Other databases on the same server

`ais_v2`, `ais_dal`, `ais_static`, `ais_both` are old copies from a
one-time ship-type backfill (June 2026; the scripts are in git history). `ais_v2`
is used by a separate app (ocean_noise_visualizer). This site only uses
`ais`.

## Noise model maps (Layers panel)

Monthly mean noise level (dB) from an ocean noise model, Feb 2020 - Apr
2021, as GeoTIFFs in `<live folder>/pipeline/noise_data/<variable>_f<freq>_d<depth>/YYYY-MM.tif`:

- `combined_noise` and `vessel_noise`: 5 frequencies x 19 depths each.
- `wind_noise`: 5 frequencies, no depth.

Made from daily NetCDFs on `/mnt/shared_remote` by
`pipeline/noise_to_geotiff.py` (see `pipeline/noise_dev.md`). Only a few
are in git; the live folder has the full set.

## Seabed depth

`/home/shared/bathymetry`:

- `nl_bioregion_compilation_2023.nc`: main source, 100 m grid.
- `eastern_canada_3_isl_2015.nc`: fills the gaps of the first.
- `topo15_try.nc`: the sound model's own seafloor file (Scenario tab).

Used for the cursor depth readout (`analysis/bathymetry.py`) and the
zoom 11-12 basemap tiles (`pipeline/make_bathymetry_tiles.py`).

## Noise impact (Impacts panel)

- **Thresholds** per hearing group, impact and metric: the Excel workbook
  inside the noise impact package (`noise_impact_code/`). Change
  thresholds there, not in this repo.
- **Sound propagation runs**: one per pile point, day, source depth and
  frequency, made by the runner, kept in `/home/shared/soundModelRuns`
  (about 40-110 MB each; full runs on `/tank`). Ocean data exists only for
  **January 2022**, so only those days can be picked.
- **Preset sites** (Scenario tab's Site list): `/home/shared/soundModelRuns/presets.json`,
  edited on the Admin page. Each has a name, point, source depth, frequency
  and the date of its model run.

## Data in the frontend code

- `frontend/src/data/cha_regions.json`, `wea_regions.json`: Critical
  Habitat and Wind Energy Area shapes (GeoJSON).
- `frontend/src/data/moorings.ts`: AMAR mooring deployments, typed by hand.
- `frontend/src/data/colors.json`: every colour in the app (also read by
  the backend's charts).
