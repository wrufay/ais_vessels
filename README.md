# Vessel Tracks

A web map for DFO staff, run on one server on the DFO network. It shows:

- **Tracks**: where each ship went (AIS data), split into trips.
- **Regions**: pick or draw an area, then Analyse (charts), All traffic
  (every ship's dots) or Heat map (time ships spent per area).
- **Moorings**: AMAR acoustic recorder locations.
- **Map / Layers**: basemaps, seabed depth, and ocean noise model maps
  (vessel, wind, combined noise).
- **Impacts**: pile-driving noise impact zones per marine species group,
  from a sound propagation model run for the chosen point and date.
- **Feedback** from users, and an **Admin** page (feedback inbox, usage
  counts, sound model runs).

Addresses on the DFO network:

| Site | Address | What it is |
|---|---|---|
| Live | `http://<server>` (port 80) | the approved version |
| Preview | `http://<server>:8888` | next version, for team review before it goes live |
| Admin | `http://<server>/admin` | password in the live folder's `.env` |

`<server>` is the server's address on the DFO network (ask the team).

## Which document to read

| You want to... | Read |
|---|---|
| Take over the project: what is running, what is open | [HANDOFF.md](HANDOFF.md) |
| Deploy, restart, roll back, or fix the running site | [DEPLOYMENT.md](DEPLOYMENT.md) |
| Know what is in the database and where data comes from | [DATA.md](DATA.md) |
| Change the code: layout, conventions, how to add things | [DEVELOPMENT.md](DEVELOPMENT.md) |
| Known limits worth fixing later | [CONCERN.md](CONCERN.md) |
| Load or convert data (scripts) | [pipeline/README.md](pipeline/README.md) |
| Backend logic modules | [analysis/README.md](analysis/README.md) |
| Frontend files and style rules | [frontend/README.md](frontend/README.md) |
| Change the disclaimer popup or About page text | [frontend/src/content/README.md](frontend/src/content/README.md) |

## How it is built

```
browser ── nginx (frontend container: React + OpenLayers)
              │  /api/...
              ▼
           FastAPI backend (main.py + analysis/*.py)
              │
              ├── PostgreSQL + TimescaleDB (db container): AIS positions, ships,
              │     feedback, usage counts
              ├── noise GeoTIFFs, seabed depth files, map tiles (folders)
              └── sound model runs in /home/shared/soundModelRuns
                    ▲
                    └── pipeline/sound_model_runner.py (on the host, in tmux)

cron job ── pipeline/ingest_ccg_streaming.py ── loads new CCG AIS data
```

All three services run in Docker (`docker-compose.yml`). The scripts in
`pipeline/` run outside Docker.

## Set up from scratch (new machine)

On the current server everything is already set up; see
[DEPLOYMENT.md](DEPLOYMENT.md) instead.

1. Install Docker and add yourself to the `docker` group
   (`sudo usermod -aG docker $USER`, then log out and in; until then use
   `sg docker -c "..."`).
2. Clone the repo. Clone the noise impact package next to it (gitignored):
   `git clone /home/shared/git/noise_impact_code.git noise_impact_code`.
3. Make a `.env` file in the repo folder (gitignored):
   ```
   PGDATA_PATH=/absolute/path/to/pgdata      # where Postgres keeps its files
   FEEDBACK_INBOX_PASSWORD=choose-a-password # for /admin and /feedback-inbox
   ```
4. Make sure the shared folders the backend mounts exist (see
   `docker-compose.yml` and [DEPLOYMENT.md](DEPLOYMENT.md)).
5. Start: `docker compose up --build -d`. The site is on port 80.
6. Load data with the scripts in `pipeline/` (Python venv:
   `python -m venv venv && venv/bin/pip install -r pipeline/requirements.txt`).
