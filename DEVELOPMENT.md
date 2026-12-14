# Development

Code layout, conventions, and how to add common things. For running and
deploying, see [DEPLOYMENT.md](DEPLOYMENT.md); for the data, [DATA.md](DATA.md).

## Layout

| Folder / file | What it is |
|---|---|
| `main.py` | FastAPI backend: every `/api/...` route. Small routes do their work here; bigger logic is in `analysis/` |
| `analysis/` | backend logic: charts and heat maps (`plots.py`), noise overlay (`noise.py`), depth (`bathymetry.py`), noise impact (`noise_impact.py`, `sound_model.py`). See [analysis/README.md](analysis/README.md) |
| `frontend/` | React + TypeScript + Vite, Tailwind CSS, OpenLayers map. See [frontend/README.md](frontend/README.md) |
| `pipeline/` | scripts run outside the web app: data loading, file conversion, the sound model runner. See [pipeline/README.md](pipeline/README.md) |
| `docker/` | backend Dockerfile, `init.sql` (tables for a brand-new db) |
| `docker-compose.yml` | live site: db + backend + frontend |
| `docker-compose.preview.yml` | preview site: backend + frontend, uses the live db |
| `noise_impact_code/` | gitignored clone of the `ns_pile_driving_noise_mapping` package (`/home/shared/git/noise_impact_code.git`) |

Every Python file starts with a docstring saying what it does and how to
run it. Every frontend file starts with a comment saying what it is.

## How a request flows

1. The browser loads the React app from nginx (frontend container).
2. The app calls `/api/...`. In production nginx passes those to the
   backend container. In development the Vite dev server calls the
   backend at `VITE_API_URL` directly.
3. `main.py` checks the request (pydantic models), queries the db with
   `query()` (small results) or `query_df()` (millions of rows, straight
   into pandas), and calls `analysis/` for the heavy work.

## Conventions

- **Frontend state**: `Map.tsx` owns almost all state. Panels in
  `components/` get values and handlers as props, so changes can be
  traced from one place. Bigger features keep their state in a hook
  (`useNoiseImpact.ts`, `useNoiseLayer.ts`, ...) that `Map.tsx` calls.
- **OpenLayers callbacks** (styles, click handlers) run outside React and
  can't see state. Use `useStateRef` (state + a ref that mirrors it) and
  read the ref there.
- **Colours**: all in `frontend/src/data/colors.json`, read by both the
  frontend and `analysis/plots.py`. Noise-impact zone colours are in
  `frontend/src/utils/noiseImpactStyles.ts`.
- **Dark mode**: Tailwind `dark:` classes on every colour
  (`text-slate-600 dark:text-slate-300`). Native inputs also need
  `[color-scheme:light] dark:[color-scheme:dark]`.
- **UI text**: short. One fact and, if needed, one hint. Must fit the
  288 px side panel.
- **Pipeline scripts**: docstring with **Input / Output / Commands to
  run**. Scripts are safe to stop and rerun (they skip what is done).
- **Errors from analysis code**: raise `ValueError` for bad user input
  (the route turns it into HTTP 400) and `RuntimeError` for server-side
  problems (500 or 503).
- **Tests**: there is no automated test suite. Check each change by
  using the feature on the local test server (see DEPLOYMENT.md), and run
  `npx tsc --noEmit` in `frontend/`.

## How to add common things

- **A new backend file** `analysis/x.py`: import it in `main.py` (the
  `sys.path` line already covers `analysis/`) and add
  `COPY analysis/x.py analysis/x.py` to `docker/backend.Dockerfile`.
  Without the COPY line the deployed backend crashes on start.
- **A new API route**: add it in `main.py` under the right section, with a
  one-line comment saying which frontend file calls it.
- **A new table or column**: add it to `docker/init.sql` (new databases)
  *and* run it at start-up in `main.py`'s `lifespan` with
  `IF NOT EXISTS` (the live db already exists). The preview shares the
  live db, so the change must not break the older live code.
- **Count a new feature on the Usage tab**: add the event name to
  `UsageRequest` in `main.py` and `UsageEvent` in `frontend/src/usage.ts`,
  call `trackUsage("name")`, and add a label to `FEATURE_GROUPS` in
  `frontend/src/AdminUsage.tsx`.
- **A new noise variable**: see [pipeline/noise_dev.md](pipeline/noise_dev.md).
- **A new preset site** for the Impacts panel: no code change. Admin page
  → Model runs → Preset sites.
- **More dates for the sound model**: needs more ocean data in the model
  folder first, then widen `DATE_RANGE` in `analysis/sound_model.py`.
- **A new region** (Critical Habitat / Wind Energy Area): edit
  `frontend/src/data/cha_regions.json` or `wea_regions.json` (GeoJSON,
  editable in QGIS).
- **A new mooring**: add a line to `frontend/src/data/moorings.ts`.
- **A new version of the noise impact package**: fetch it in your clone, test on
  the local test server (the module docstring of
  `analysis/noise_impact.py` lists what the site relies on), then move the
  site folders' clones to that commit when deploying.

## Known gotchas

- **Two Docker installs** on this machine: snap (`/snap/bin/docker`, the
  one running the site) and possibly another in `PATH`. If `docker ps`
  shows nothing, try `/snap/bin/docker`. Snap Docker can only see folders
  under `/home` (not `/tank`, not `/tmp`).
- **Docker group**: a login session older than your group membership
  needs `sg docker -c "..."`.
- **Restart what you edit**: a running bash loop or a uvicorn without
  `--reload` does not see file changes.
- **A sample of the noise GeoTIFFs is in git** on purpose (a few
  frequency/depth combos, so a fresh clone can show something). The live folder has the full set as
  untracked or changed files; don't untrack or "clean" them.
- **Noise impact needs the sound model runner.** Without it, existing runs
  still work and new settings say "Model runner is off".
- **The map picture download** needs `/home/shared/natural_earth` and
  `/home/shared/WEA_shapefiles` mounted, and `CARTOPY_DATA_DIR` set;
  otherwise cartopy tries to download coastlines from the internet.
- **The browser pane / some remote sessions have no WebGL**: the map's
  dot layers use WebGL, so the map can look empty there. Use a normal
  browser.
- **Dates are UTC** everywhere in the AIS data and track times. The Usage
  tab counts days in Halifax time.
