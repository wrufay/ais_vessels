# Analysis

Shared logic imported by both `main.py` and `mock_api/main.py`, so behavior
is identical regardless of which backend is running.

## Files

- **`noise.py`** — loads noise GeoTIFFs, renders map overlays. Only
  `combined_noise` is currently supported; a requested (freq, depth) must
  match an already-converted GeoTIFF exactly, no fallback if it doesn't.
- **`bathymetry.py`** — water depth at a point for the map's cursor
  readout, read from the seabed depth files in `/home/shared/bathymetry`
  (same sources and gap rule as `pipeline/make_bathymetry_tiles.py`).
- **`plots.py`** — region-stats plotting (vessel types, speed, density) for
  the region analysis panel.
- **`noise_impact.py`** — wraps the `ns_pile_driving_noise_mapping` package
  to compute pile-driving noise-impact zones per scenario/hearing-group/
  impact-type/metric. Needs the real package (`noise_impact_code/`).
  Its downloads are the zones as a zipped Shapefile or GeoPackage, or a
  map picture (.png) drawn by the package's `create_impact_figure`, which
  needs `/home/shared/natural_earth` and `/home/shared/WEA_shapefiles`
  (see `DEVELOPMENT.md`).
- **`sound_model.py`** — the scenario (pile location, date, source depth,
  frequency): its limits, and finding, requesting and reading the sound
  propagation model run each scenario needs. Runs are made by
  `pipeline/sound_model_runner.py` on the host, in
  `/home/shared/soundModelRuns`.

## To review

- *(nothing flagged right now)*
