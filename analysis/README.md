# Analysis

Backend logic that `main.py` imports. Each file's docstring explains it in
more detail. A new file here also needs a `COPY` line in
`docker/backend.Dockerfile`.

## Files

- **`plots.py`**: the Regions panel's maths and charts. Analyse charts
  (ship types per day, mean speed per day, density map) as base64 PNGs,
  and the Heat map overlay. Density = time ships spent in each cell
  (vessel-hours per km² per day), worked out by following each ship
  between pings, so busy and sparse data sources compare fairly.
  Colours come from `frontend/src/data/colors.json`.
- **`noise.py`**: the noise model overlay. Reads one GeoTIFF from
  `pipeline/noise_data/` and draws it as a coloured PNG. The requested
  frequency and depth must match a converted GeoTIFF exactly.
- **`bathymetry.py`**: water depth at a point for the cursor readout, and
  the path of a seabed basemap tile. Reads `/home/shared/bathymetry` (same
  files and rule as `pipeline/make_bathymetry_tiles.py`).
- **`sound_model.py`**: the noise impact "scenario" (pile point, date,
  source depth, frequency): its limits, preset sites, and finding,
  requesting, listing and deleting sound model runs. It never runs the
  model itself: it writes job files that `pipeline/sound_model_runner.py`
  picks up.
- **`noise_impact.py`**: the bridge to the
  `ns_pile_driving_noise_mapping` package (in `noise_impact_code/`). Runs
  it for one scenario and returns zones as GeoJSON, or as a Shapefile /
  GeoPackage zip with a README, or a map picture. Adds custom thresholds,
  mitigation systems and source level formulas on top. Its docstring lists
  what it relies on in the package, to check when the package changes.
