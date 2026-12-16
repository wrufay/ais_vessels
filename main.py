"""
FastAPI backend: every /api/... route the website uses.

Sections below, in order: vessels (Tracks panel), regions (Analyse, All
traffic, Heat map), noise overlay (Layers panel), depth and basemap tiles,
noise impact (Impacts panel), feedback, Admin page (model runs, preset
sites, usage counts), disclaimer and About texts. Heavy logic lives in analysis/*.py; this file mostly
checks the request, queries the database and passes data on.

Database: PostgreSQL + TimescaleDB, tables in docker/init.sql (ais_positions,
vessels, ingestion_log, feedback, usage_events, site_texts,
disclaimer_resets). The data is loaded by the
scripts in pipeline/, never by this file.

Environment variables:
    DATABASE_URL             required, e.g. postgresql://postgres:postgres@db:5432/ais
    CORS_ORIGINS             comma list of frontend addresses allowed to call the API
    FEEDBACK_INBOX_PASSWORD  password for /feedback-inbox and /admin (unset = locked)
    USAGE_SITE               "live" saves usage counts; anything else saves none
    CARTOPY_DATA_DIR         coastline files for the noise impact map picture
The compose files set all of these (password from the folder's .env).

How to run
----------
In Docker (live and preview sites), rebuild after each change:

    docker compose up -d --build --no-deps backend

Locally, with auto-reload on save (needs a reachable database; see
DEPLOYMENT.md for the local test server set-up used on this machine):

    DATABASE_URL=postgresql://postgres:postgres@localhost:5432/ais \
      python -m uvicorn main:app --reload --port 8000

A new analysis/*.py file must also get a COPY line in
docker/backend.Dockerfile, or the deployed backend fails to start.
"""

import hmac
import io
import json
import os
import sys
import threading
import time
from contextlib import asynccontextmanager
from datetime import date, timedelta
from typing import Annotated, Literal

import numpy as np # type: ignore
import pandas as pd # type: ignore
import psycopg2 # type: ignore
import psycopg2.errors # type: ignore
import psycopg2.extras # type: ignore
from fastapi import FastAPI, Header, HTTPException, Query, Response
from fastapi.responses import FileResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, StringConstraints
import shapely # type: ignore
from shapely.geometry import shape # type: ignore

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "analysis"))
from plots import plot_vessel_types, plot_speed_overall, plot_vessel_density, render_vessel_density_overlay, ORDERED_TYPES, classify_ship_type  # noqa: E402 # type: ignore
from noise import render_noise_overlay, noise_range, NOISE_DATA_DIR, combo_dirname, parse_combo_dirname  # noqa: E402 # type: ignore
from bathymetry import depth_at, tile_path as bathy_tile_path  # noqa: E402 # type: ignore
from noise_impact import list_options as list_noise_impact_options, list_parameter_info as list_noise_impact_info, compute_impact as compute_noise_impact, export_impact as export_noise_impact, weighting_reductions  # noqa: E402 # type: ignore
from sound_model import list_scenario_options, run_status as sound_model_run_status, request_run as request_sound_model_run, seafloor_depth as sound_model_seafloor_depth, list_finished_runs as list_sound_model_runs, list_saved_runs as list_saved_sound_model_runs, delete_runs as delete_sound_model_runs, list_presets as list_preset_sites, add_preset as add_preset_site, rename_preset as rename_preset_site, delete_preset as delete_preset_site, move_preset_first as move_preset_site_first, run_preset as run_preset_site  # noqa: E402 # type: ignore

# reads DATABASE_URL from environment (REQUIRED)
DATABASE_URL: str = os.environ["DATABASE_URL"]


# Runs one SQL query and returns its rows as dicts (column name -> value).
# A new connection per call: simple, and fast enough for this site's traffic.
def query(sql: str, params=None) -> list[dict]:
    with psycopg2.connect(DATABASE_URL) as conn:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute(sql, params or [])
            return [dict(r) for r in cur.fetchall()]


# Same as query(), but for results with millions of rows: streams them out of
# Postgres as CSV straight into a DataFrame, instead of building one Python
# dict per row (which is slow and can run the server out of memory). With no
# rows, pandas can't tell the column types, so callers ask for numbers explicitly
# (e.g. .to_numpy(float)) where they need them.
def query_df(sql: str, params=None) -> pd.DataFrame:
    buf = io.BytesIO()
    with psycopg2.connect(DATABASE_URL) as conn:
        with conn.cursor() as cur:
            copy_sql = cur.mogrify(f"COPY ({sql}) TO STDOUT WITH CSV HEADER", params or []).decode()
            cur.copy_expert(copy_sql, buf)
    buf.seek(0)
    return pd.read_csv(buf)


# Same statement as docker/init.sql's -- also run on every startup because
# init.sql only runs when a brand-new database is created, and the live
# database predates this table.
FEEDBACK_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS feedback (
    id          BIGSERIAL PRIMARY KEY,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    category    TEXT NOT NULL CHECK (category IN ('issue', 'feature', 'other')),
    title       TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
    message     TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 2000),
    email       TEXT,
    status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('new', 'pending', 'in_progress', 'completed', 'rejected')),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
"""

# Adds the title column to feedback tables created before it existed;
# submissions from back then get "(no title)". No-op once it's there.
FEEDBACK_TITLE_COLUMN_SQL = """
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS
    title TEXT NOT NULL DEFAULT '(no title)' CHECK (char_length(title) BETWEEN 1 AND 120);
ALTER TABLE feedback ALTER COLUMN title DROP DEFAULT;
"""

# Anonymous usage counts for the Admin page's Usage tab -- one row per visit or
# feature use. No names or IP addresses: visitor is a random ID kept in the
# browser. Which events exist is checked by the API (UsageRequest), not here, so
# counting a new feature later needs no database change.
USAGE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS usage_events (
    id          BIGSERIAL PRIMARY KEY,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    site        TEXT NOT NULL CHECK (site IN ('live', 'preview', 'dev')),
    visitor     TEXT NOT NULL CHECK (visitor ~ '^[0-9a-f]{32}$'),
    event       TEXT NOT NULL CHECK (char_length(event) BETWEEN 1 AND 40)
);
CREATE INDEX IF NOT EXISTS usage_events_site_time ON usage_events (site, created_at);
"""

# The disclaimer popup and About page texts (markdown), edited on the Admin
# page's Disclaimer tab. Each save adds a row, so earlier versions stay; the
# newest row of each name is the one shown. Live and preview share it.
SITE_TEXTS_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS site_texts (
    id          BIGSERIAL PRIMARY KEY,
    saved_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    name        TEXT NOT NULL CHECK (name IN ('disclaimer', 'about')),
    body        TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 100000)
);
CREATE INDEX IF NOT EXISTS site_texts_name_time ON site_texts (name, saved_at DESC);
"""

# Each click on the Disclaimer tab's reset button adds a row. The newest row's
# id is mixed into the popup's version (frontend content/markdown.ts), so
# everyone agreed to an older one is asked again, with the text unchanged.
DISCLAIMER_RESETS_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS disclaimer_resets (
    id          BIGSERIAL PRIMARY KEY,
    reset_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
"""

# Lets older feedback tables hold the "new" status (rebuilds the allowed-status
# rule; existing rows keep theirs). The default stays 'pending' so a backend
# still on older code never saves a status its inbox doesn't know; this code
# saves 'new' itself.
FEEDBACK_NEW_STATUS_SQL = """
ALTER TABLE feedback DROP CONSTRAINT IF EXISTS feedback_status_check;
ALTER TABLE feedback ADD CONSTRAINT feedback_status_check
    CHECK (status IN ('new', 'pending', 'in_progress', 'completed', 'rejected'));
"""


# Runs once when the backend starts: makes sure the feedback, usage and site
# text tables exist and are up to date (safe to repeat; each statement is a no-op once done).
@asynccontextmanager
async def lifespan(app: FastAPI):
    conn = psycopg2.connect(DATABASE_URL)
    try:
        with conn, conn.cursor() as cur:
            cur.execute(FEEDBACK_TABLE_SQL)
            cur.execute(FEEDBACK_TITLE_COLUMN_SQL)
            cur.execute(FEEDBACK_NEW_STATUS_SQL)
            cur.execute(USAGE_TABLE_SQL)
            cur.execute(SITE_TEXTS_TABLE_SQL)
            cur.execute(DISCLAIMER_RESETS_TABLE_SQL)
    finally:
        conn.close()
    yield

app = FastAPI(lifespan=lifespan)

CORS_ORIGINS = os.environ.get(
    "CORS_ORIGINS",
    "http://localhost,http://localhost:3000,http://localhost:5173",
).split(",")
app.add_middleware(
    CORSMiddleware, allow_origins=CORS_ORIGINS, allow_methods=["*"], allow_headers=["*"],
    # lets a cross-origin frontend (VITE_API_URL dev setup) read file
    # download names, e.g. /api/noise-impact/export's zip
    expose_headers=["Content-Disposition"],
)


# --- HEALTH ---

# health check endpoint to confirm API is reachable
@app.get("/")
def root():
    return {"message": "app is running"}


# --- VESSELS ---

# returns VALID vessels (contains position data, MMSI in range)
# used for the vessel tracks feature to filter the displayed list based on date.
@app.get("/api/vessels")
def get_vessels(start: str | None = Query(None), end: str | None = Query(None)):
    params: list = []
    date_filter = ""
    if start and end:
        date_filter = "AND received_at >= %s AND received_at <= %s"
        params = [start, end]

    rows = query(f"""
        SELECT
            p.mmsi,
            v.name AS vessel_name,
            v.ship_type,
            p.source,
            p.point_count
        FROM (
            SELECT mmsi, source, COUNT(*) AS point_count,
                   MAX(received_at) AS last_seen
            FROM ais_positions
            WHERE mmsi BETWEEN 200000000 AND 799999999
            {date_filter}
            GROUP BY mmsi, source
        ) p
        LEFT JOIN vessels v USING (mmsi)
        ORDER BY v.name NULLS LAST, p.mmsi
    """, params or None)
    return {"vessels": rows, "count": len(rows)}


@app.get("/api/ccg/status")
def get_ccg_status():
    """Freshness of the live CCG terrestrial AIS feed — most recent position
    timestamp actually ingested, so the UI can show "updated N min ago"."""
    rows = query(
        "SELECT MAX(received_at) AS last_position_at FROM ais_positions WHERE source = 'CCG_terrestrial'"
    )
    last = rows[0]["last_position_at"] if rows else None
    return {"last_position_at": last.isoformat() if last else None}


# define MAXIMUM number of points shown per route.
# longer routes get downsampled to prevent slowing down the application, adjust if desired.
MAX_ROUTE_POINTS = 500

# pings further apart than this are not joined by the track line (no data in between).
TRACK_GAP_SECONDS = 60 * 60

# The track line is drawn from ALL pings (not just the kept dots), thinned by
# shape: every ping stays within this many metres of the line. A line is cheap
# to draw, but to keep the answer small the allowance doubles until the line
# has at most MAX_PATH_POINTS points (only for very long or very busy ranges).
TRACK_PATH_TOLERANCE_M = 10
MAX_PATH_POINTS = 20_000

# A "trip" where the ship never really moved -- all pings within this many
# metres of each other and none at this speed (knots) or faster -- is marked
# as in harbour: the ship sat at its berth with AIS on, and its GPS wobble
# would otherwise look like a tiny, messy trip.
HARBOUR_MAX_SPREAD_M = 100
HARBOUR_MAX_SPEED_KN = 1

# A gap over TRACK_GAP_SECONDS (no pings heard) only ends a trip when the ship
# sat still across it -- moved under TRIP_SPLIT_MOVE_M, e.g. a night in harbour
# -- or it lasted over TRIP_SPLIT_GAP_SECONDS. Otherwise the ship kept moving
# out of the shore receivers' range: the gap stays inside the trip and is sent
# as a "no signal" line (drawn dashed), so one journey isn't cut into pieces.
TRIP_SPLIT_MOVE_M = 1000
TRIP_SPLIT_GAP_SECONDS = 12 * 60 * 60


# Douglas-Peucker: start with a straight line from the first to the last point,
# keep the point furthest from it if it is more than tol away, and repeat on
# both halves. Straight runs shrink to their two ends; turns keep their points.
# x, y in metres. Returns the indices of the points to keep.
def simplify_line(x, y, tol: float):
    n = len(x)
    keep = np.zeros(n, dtype=bool)
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        dx, dy = x[b] - x[a], y[b] - y[a]
        px, py = x[a + 1:b] - x[a], y[a + 1:b] - y[a]
        length2 = dx * dx + dy * dy
        t = np.clip((px * dx + py * dy) / length2, 0, 1) if length2 > 0 else 0
        dist = np.hypot(px - t * dx, py - t * dy)
        i = int(np.argmax(dist))
        if dist[i] > tol:
            m = a + 1 + i
            keep[m] = True
            stack += [(a, m), (m, b)]
    return np.flatnonzero(keep)


# Metres on a flat map around the track's middle latitude -- close enough for
# distances within a track.
def track_metres(lon, lat):
    x = np.radians(lon) * 6_371_000 * np.cos(np.radians(lat.mean()))
    y = np.radians(lat) * 6_371_000
    return x, y


# The track line as a list of stretches (bounds = (first, end) index of each
# stretch between gaps), each a list of [lon, lat].
def track_path(lon, lat, x, y, bounds) -> list[list[list[float]]]:
    tol = TRACK_PATH_TOLERANCE_M
    while True:
        kept = [s + simplify_line(x[s:e], y[s:e], tol) for s, e in bounds if e - s > 1]
        if sum(len(k) for k in kept) <= MAX_PATH_POINTS:
            break
        tol *= 2
    # 5 decimals = about 1 m, plenty for a line and keeps the answer small.
    return [[[round(lon[i], 5), round(lat[i], 5)] for i in k] for k in kept]


# True when a trip never really moved (see HARBOUR_MAX_SPREAD_M above).
def in_harbour(x, y, sog) -> bool:
    spread = np.hypot(x.max() - x.min(), y.max() - y.min())
    return bool(spread <= HARBOUR_MAX_SPREAD_M and sog.max() < HARBOUR_MAX_SPEED_KN)


# returns position history for ONE vessel, by MMSI (downsampled if long)
# used by Map.tsx when displaying a vessel's track on the map when selecting it in the list.
@app.get("/api/vessel/{mmsi}/route")
def get_vessel_route(
    mmsi: int,
    start: str | None = Query(None),
    end: str | None = Query(None),
):
    sql = """
        SELECT
            EXTRACT(EPOCH FROM received_at)::BIGINT AS time,
            longitude, latitude, speed AS sog, course AS cog, source
        FROM ais_positions
        WHERE mmsi = %s
    """
    params: list = [mmsi]

    if start:
        sql += " AND received_at >= %s"
        params.append(start)
    if end:
        sql += " AND received_at <= %s"
        params.append(end)

    sql += " ORDER BY received_at"

    points = query(sql, params)
    total = len(points)

    # Gaps = no pings for over TRACK_GAP_SECONDS (index of the ping after each).
    # Trips are counted from every ping (not just the kept dots), so each has
    # its real first/last time and ping count.
    gaps = [i for i in range(1, total) if points[i]["time"] - points[i - 1]["time"] > TRACK_GAP_SECONDS]
    trips, path, gap_lines = [], [], []
    if total:
        lon = np.array([p["longitude"] for p in points], dtype=float)
        lat = np.array([p["latitude"] for p in points], dtype=float)
        sog = np.array([p["sog"] or 0 for p in points], dtype=float)
        x, y = track_metres(lon, lat)

        # Whether the gap before ping i ends a trip (see TRIP_SPLIT_* above).
        def ends_trip(i):
            moved = np.hypot(x[i] - x[i - 1], y[i] - y[i - 1])
            return moved < TRIP_SPLIT_MOVE_M or points[i]["time"] - points[i - 1]["time"] > TRIP_SPLIT_GAP_SECONDS

        starts = [0] + [i for i in gaps if ends_trip(i)]
        trips = [
            {"start": points[s]["time"], "end": points[e - 1]["time"], "pings": e - s,
             "in_harbour": in_harbour(x[s:e], y[s:e], sog[s:e])}
            for s, e in zip(starts, starts[1:] + [total])
        ]
        # The solid line breaks at every gap; gaps inside a trip get a
        # straight "no signal" line from the last ping before to the first after.
        stretches = [0] + gaps
        path = track_path(lon, lat, x, y, list(zip(stretches, stretches[1:] + [total])))
        # With its times and length, for the "No signal" popup on hover.
        gap_lines = [
            {"start": points[i - 1]["time"], "end": points[i]["time"],
             "km": round(float(np.hypot(x[i] - x[i - 1], y[i] - y[i - 1])) / 1000, 1),
             "line": [[round(lon[i - 1], 5), round(lat[i - 1], 5)], [round(lon[i], 5), round(lat[i], 5)]]}
            for i in gaps if not ends_trip(i)
        ]

    # Dots: every Nth ping, plus always the very last one so the end marker
    # sits where the ship really finished.
    keep = range(total)
    if total > MAX_ROUTE_POINTS:
        step = total / MAX_ROUTE_POINTS
        keep = [int(i * step) for i in range(MAX_ROUTE_POINTS - 1)] + [total - 1]
    points = [points[k] for k in keep]
    return {"mmsi": mmsi, "points": points, "count": len(points), "total": total, "sampled": total > MAX_ROUTE_POINTS, "trips": trips, "path": path, "gap_lines": gap_lines}


# --- REGIONS ---

# Body of the three region routes: the drawn or picked shape and the days.
class RegionRequest(BaseModel):
    polygon: dict  # GeoJSON polygon
    start: str
    end: str  # a day (YYYY-MM-DD), included in full: queries use < end + 1 day


@app.post("/api/region/vessels")
def get_region_vessels(req: RegionRequest):
    """Lightweight endpoint — positions + MMSI list only, no plots."""
    try:
        polygon = shape(req.polygon)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid GeoJSON polygon")

    minx, miny, maxx, maxy = polygon.bounds
    df = query_df("""
        SELECT p.mmsi, p.latitude AS lat, p.longitude AS lon, p.speed AS sog, v.ship_type,
               p.source, floor(extract(epoch FROM p.received_at) / 120)::bigint AS slot
        FROM ais_positions p
        LEFT JOIN vessels v USING (mmsi)
        WHERE p.received_at >= %s AND p.received_at < %s::date + 1
          AND p.latitude  BETWEEN %s AND %s
          AND p.longitude BETWEEN %s AND %s
          AND p.mmsi BETWEEN 200000000 AND 799999999
        ORDER BY p.mmsi, p.received_at
    """, [req.start, req.end, miny, maxy, minx, maxx])

    # Filter to exact polygon, checking all points in one go
    shapely.prepare(polygon)
    df = df[shapely.contains_xy(polygon, df["lon"].to_numpy(float), df["lat"].to_numpy(float))]

    # For the live CCG feed (2026 on, tagged by pipeline/ingest_ccg_streaming.py)
    # keep only each vessel's first position in every 2-minute slot: it has a
    # position every few seconds, so most dots sat on top of each other and
    # the map lagged drawing them. Other sources (the older satellite data)
    # are sparse already and are kept as they are.
    live = df[df["source"] == "CCG_terrestrial"]
    repeats = live.index[live.duplicated(["mmsi", "slot"])]
    df = df.drop(index=repeats).drop(columns=["source", "slot"])
    df["ship_type"] = df["ship_type"].astype("Int64")  # whole numbers in the JSON (81, not 81.0)

    # The reply is written out by pandas rather than returned as one dict per
    # point: FastAPI's own JSON conversion of a dict per point is very slow
    # when there are hundreds of thousands of points.
    mmsis = json.dumps(sorted(df["mmsi"].unique().tolist()))
    positions = df.to_json(orient="records")
    return Response(content=f'{{"vessel_mmsis": {mmsis}, "positions": {positions}}}', media_type="application/json")


# vessel traffic density (time ships spent per cell) of a drawn region as a see-through PNG, shown on the map by the Heat map button
@app.post("/api/region/heatmap")
def get_region_heatmap(req: RegionRequest):
    try:
        polygon = shape(req.polygon)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid GeoJSON polygon")

    minx, miny, maxx, maxy = polygon.bounds
    pad = 0.1  # degrees: pings just outside let ships be followed in across the edge
    df = query_df("""
        SELECT p.mmsi, extract(epoch FROM p.received_at) AS t, p.latitude, p.longitude
        FROM ais_positions p
        WHERE p.received_at >= %s AND p.received_at < %s::date + 1
          AND p.latitude  BETWEEN %s AND %s
          AND p.longitude BETWEEN %s AND %s
          AND p.mmsi BETWEEN 200000000 AND 799999999
    """, [req.start, req.end, miny - pad, maxy + pad, minx - pad, maxx + pad])

    if df.empty or not shapely.contains_xy(polygon, df["longitude"].to_numpy(float), df["latitude"].to_numpy(float)).any():
        return {"image": None, "extent": None, "error": "No vessel activity found in this region for the selected dates."}
    n_days = (pd.Timestamp(req.end) - pd.Timestamp(req.start)).days + 1
    try:
        return {**render_vessel_density_overlay(df, polygon, max(1, n_days)), "error": None}
    except ValueError as e:
        return {"image": None, "extent": None, "error": str(e)}


# runs a FULL analysis on a drawn region (daily vessel counts by type, speed distribution, density plot)
# used by Map.tsx for the region-analysis feature when showing results inside the pop-up modal
@app.post("/api/analysis/region")
def analyse_region(req: RegionRequest):
    try:
        polygon = shape(req.polygon)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid GeoJSON polygon")

    minx, miny, maxx, maxy = polygon.bounds
    pad = 0.1  # degrees: as for the heat map, pings just outside let ships be followed in

    df = query_df("""
        SELECT p.mmsi, extract(epoch FROM p.received_at) AS t, to_char(p.received_at, 'YYYY-MM-DD') AS day,
               p.latitude, p.longitude, p.speed, v.ship_type
        FROM ais_positions p
        LEFT JOIN vessels v USING (mmsi)
        WHERE p.received_at >= %s AND p.received_at < %s::date + 1
          AND p.latitude  BETWEEN %s AND %s
          AND p.longitude BETWEEN %s AND %s
          AND p.mmsi BETWEEN 200000000 AND 799999999
    """, [req.start, req.end, miny - pad, maxy + pad, minx - pad, maxx + pad])

    # Exact polygon, checking all points in one go
    shapely.prepare(polygon)
    inside = shapely.contains_xy(polygon, df["longitude"].to_numpy(float), df["latitude"].to_numpy(float))
    if not inside.any():
        return {"days": [], "total_positions": 0, "unique_vessels": 0, "plots": {}}

    # The density map uses the pings around the region too, so it is made
    # before the rest is cut down to the region itself
    n_days = (pd.Timestamp(req.end) - pd.Timestamp(req.start)).days + 1
    try:
        density_plot = plot_vessel_density(df, polygon, max(1, n_days))
    except ValueError:
        density_plot = None
    df = df[inside]

    # classify each ship-type code once, not once per position
    labels = {code: classify_ship_type(code) for code in df["ship_type"].unique()}
    df["type_label"] = df["ship_type"].map(labels).fillna("unknown")

    # Daily unique vessel counts by type
    daily_counts = (
        df.groupby(["day", "type_label"])["mmsi"]
        .nunique()
        .unstack(fill_value=0)
        .reindex(columns=ORDERED_TYPES, fill_value=0)
    )

    # Daily stats for JSON response (only the types seen that day)
    days = [
        {"date": day, "vessel_counts": {t: int(n) for t, n in counts.items() if n > 0}}
        for day, counts in daily_counts.iterrows()
    ]
    daily_counts.index = pd.to_datetime(daily_counts.index)

    unique_vessels = int(df["mmsi"].nunique())

    plots = {
        "vessel_types":  plot_vessel_types(daily_counts),
        "speed_overall": plot_speed_overall(df[["day", "speed"]].rename(columns={"speed": "speed"})),
    }
    if density_plot:
        plots["vessel_density"] = density_plot
    else:
        plots["vessel_density_error"] = "Not enough position data for a density map."

    return {
        "days": days,
        "total_positions": len(df),
        "unique_vessels": unique_vessels,
        "plots": plots,
    }



# --- NOISE MODEL OVERLAY ---

@app.get("/api/noise/available")
def get_noise_available():
    """Return available (variable, freq, depth) combinations by scanning noise_data/."""
    result: dict[str, list[dict]] = {}
    try:
        entries = os.listdir(NOISE_DATA_DIR)
    except FileNotFoundError:
        return result
    for name in entries:
        if not os.path.isdir(os.path.join(NOISE_DATA_DIR, name)):
            continue
        parsed = parse_combo_dirname(name)
        if parsed:
            var, freq, depth = parsed
            result.setdefault(var, []).append({"freq": freq, "depth": depth})
    return result


@app.get("/api/noise/dates")
def get_noise_dates(
    variable: str = Query("combined_noise"),
    freq: float = Query(50),
    depth: float = Query(10),
):
    """Return sorted list of available date strings for a given variable/freq/depth."""
    dir_path = os.path.join(NOISE_DATA_DIR, combo_dirname(variable, freq, depth))
    try:
        files = os.listdir(dir_path)
    except FileNotFoundError:
        return []
    dates = sorted(f[:-4] for f in files if f.endswith(".tif"))
    return dates


# returns minimum and maximum noise values (dB) for a given combination (date, variable, frequency, depth)
# used by useNoiseLayer.ts to set the color scale before drawing the noise overlay
@app.get("/api/noise/range")
def get_noise_range(
    date: str = Query(..., description="YYYY-MM-DD (daily) or YYYY-MM (monthly)"),
    variable: str = Query("combined_noise"),
    freq: float = Query(50),
    depth: float = Query(10, description="Depth in metres; must match an already-converted GeoTIFF exactly (see analysis/noise.py's module docstring for how to convert more)"),
):
    try:
        vmin, vmax = noise_range(date, variable=variable, freq=freq, depth=depth)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"No noise data for {date}")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"vmin": round(vmin, 1), "vmax": round(vmax, 1)}


# renders the noise data as a PNG image, for the map overlay
# used by useNoiseLayer.ts (main noise layer)
@app.get("/api/noise/overlay")
def get_noise_overlay(
    date: str = Query(..., description="YYYY-MM-DD (daily) or YYYY-MM (monthly)"),
    variable: str = Query("combined_noise"),
    freq: float = Query(50),
    depth: float = Query(10),
    vmin: float | None = Query(None, description="Override the auto colour-scale minimum (dB)"),
    vmax: float | None = Query(None, description="Override the auto colour-scale maximum (dB)"),
):
    try:
        png = render_noise_overlay(date, variable=variable, freq=freq, depth=depth, vmin=vmin, vmax=vmax)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"No noise data for {date}")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return Response(content=png, media_type="image/png")


# water depth under the map cursor, for the lat/lon readout
# used by useCursorDepth.ts
@app.get("/api/depth")
def get_depth(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
):
    """Depth in whole metres, or null over land / outside the bathymetry
    files (see analysis/bathymetry.py)."""
    try:
        return {"depth_m": depth_at(lat, lon)}
    except FileNotFoundError:
        raise HTTPException(status_code=503, detail="Bathymetry files not available")


# seabed tiles that fill the zoom levels Esri's Ocean basemap doesn't have
# used by useBasemap.ts (oceanFillLayer)
@app.get("/api/bathy-tiles/{z}/{x}/{y}.webp")
def get_bathy_tile(z: int, x: int, y: int):
    path = bathy_tile_path(z, x, y)
    if path is None:
        raise HTTPException(status_code=404, detail="No tile")
    return FileResponse(path, media_type="image/webp", headers={"Cache-Control": "public, max-age=86400"})


# --- INTERACTIVE NOISE IMPACT ---

@app.get("/api/noise-impact/sites")
def get_noise_impact_sites():
    """The Scenario tab's ready-made sites and the limits for location,
    date, source depth and frequency (see analysis/sound_model.py)."""
    return list_scenario_options()


# water depth (m) at a point from the sound model's own seafloor file; null = outside its data.
# used by the Scenario tab's "Seafloor" hint and its "source at or below the seafloor" warning.
@app.get("/api/noise-impact/seafloor")
def get_noise_impact_seafloor(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
):
    try:
        return {"depth_m": sound_model_seafloor_depth(lat, lon)}
    except FileNotFoundError:
        raise HTTPException(status_code=503, detail="The sound model's seafloor file is not available")


# every finished sound model run's settings (point, date, depth, frequency).
# used by the Scenario tab's "Show finished runs on map" (dots on the map; a click reuses one).
@app.get("/api/noise-impact/finished-runs")
def get_noise_impact_finished_runs():
    return list_sound_model_runs()


class NoiseImpactScenario(BaseModel):
    # Where and when the pile is driven; checked in analysis/sound_model.py's
    # normalize, which holds the limits. name: a ready-made site's name, or
    # None for any other point (only a label).
    name: str | None = None
    lat: float
    lon: float
    date: str
    src_depth: float
    src_freq: float


# Calls a sound_model.py function, turning its errors into HTTP errors:
# ValueError = bad settings (400), RuntimeError = runner off / queue full (503).
def _scenario_errors(fn, *args):
    try:
        return fn(*args)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))


# whether the sound model has been run for these settings (ready), is running, waiting or failed.
# used by useNoiseImpact.ts for the Scenario tab's status line, and to follow a run after Run.
@app.get("/api/noise-impact/model-run")
def get_noise_impact_model_run(
    lat: float, lon: float, date: str, src_depth: float, src_freq: float,
):
    return _scenario_errors(sound_model_run_status, dict(
        lat=lat, lon=lon, date=date, src_depth=src_depth, src_freq=src_freq))


# starts a sound model run for these settings (a job for pipeline/sound_model_runner.py).
# used by useNoiseImpact.ts's handleRun when the settings have no finished run yet.
@app.post("/api/noise-impact/model-run")
def post_noise_impact_model_run(req: NoiseImpactScenario):
    return _scenario_errors(request_sound_model_run, req.model_dump())


# dB each hearing group's weighting curve takes off the noise at this frequency.
# used by the Species tab's custom thresholds to show what a weighting does.
@app.get("/api/noise-impact/weightings")
def get_noise_impact_weightings(freq: float = Query(..., gt=0)):
    return weighting_reductions(freq)


@app.get("/api/noise-impact/options")
def get_noise_impact_options():
    """Available hearing groups / impact types / metrics, sourced from the
    regulatory thresholds workbook via the noise-impact package's enums."""
    return list_noise_impact_options()


@app.get("/api/noise-impact/info")
def get_noise_impact_info():
    """Hover-tooltip text for hearing groups / impact types, sourced from
    the regulatory thresholds workbook's own Info sheet."""
    return list_noise_impact_info()


class NoiseImpactCustomThreshold(BaseModel):
    # Checked (name, metric, dB range, duplicates) in analysis/noise_impact.py's
    # _validate_custom, which holds the limits.
    name: str
    metric: str
    threshold_db: float
    # Hearing group whose curve the noise is weighted by; None = unweighted.
    weighting: str | None = None


class NoiseImpactMitigation(BaseModel):
    # system is a key of analysis/noise_impact.py's MITIGATION_SYSTEMS; the
    # reductions (dB) are checked against its ranges in _validate_mitigation.
    system: str
    il_peak_db: float
    il_sel_db: float


class NoiseImpactSourceFormula(BaseModel):
    # reference is a key of analysis/noise_impact.py's PEAK_SPL_FORMULAS or
    # SEL_STRIKE_FORMULAS; checked in _validate_source_formula.
    reference: str
    energy_kj: float
    diameter_m: float


class NoiseImpactRequest(BaseModel):
    scenario: NoiseImpactScenario
    hearing_groups: list[str]
    impact_types: list[str]
    metrics: list[str]
    # Negative metres below the surface (0 at the surface), matching the
    # underlying model's own depth coordinate convention.
    depth_range: tuple[float, float] = (-40.0, -0.01)
    spl_peak: float
    sel_single_strike: float
    n_strikes_per_pile: int
    n_piles: int = 1
    assessment_period_hours: float = 24
    # (hearing group, impact) pairs picked in the threshold grid -- zones
    # outside these are dropped (see analysis/noise_impact.py's _run_model).
    # None runs every hearing_groups x impact_types combination; [] runs
    # none of them (custom thresholds only).
    pairs: list[tuple[str, str]] | None = None
    # User-entered thresholds, run alongside the workbook ones (see
    # analysis/noise_impact.py's _run_custom).
    custom_thresholds: list[NoiseImpactCustomThreshold] = []
    # Noise mitigation system, taken off the source levels; None = none.
    mitigation: NoiseImpactMitigation | None = None
    # Works out spl_peak from hammer energy and pile diameter instead (the
    # spl_peak sent is then ignored); None = use spl_peak as typed.
    peak_spl_formula: NoiseImpactSourceFormula | None = None
    # The same for sel_single_strike, with its own hammer energy and diameter.
    sel_strike_formula: NoiseImpactSourceFormula | None = None


# returns impact zones after running the pile-driving noise-impact model for one scenario.
# used by useNoiseImpact.ts when you run the impact calculation with user-inputted parameter values.
@app.post("/api/noise-impact/compute")
def post_noise_impact_compute(req: NoiseImpactRequest):
    try:
        return compute_noise_impact(
            scenario=req.scenario.model_dump(),
            hearing_groups=req.hearing_groups,
            impact_types=req.impact_types,
            metrics=req.metrics,
            depth_range=req.depth_range,
            spl_peak=req.spl_peak,
            sel_single_strike=req.sel_single_strike,
            n_strikes_per_pile=req.n_strikes_per_pile,
            n_piles=req.n_piles,
            assessment_period_hours=req.assessment_period_hours,
            pairs=req.pairs,
            custom_thresholds=[c.model_dump() for c in req.custom_thresholds],
            mitigation=req.mitigation.model_dump() if req.mitigation else None,
            peak_spl_formula=req.peak_spl_formula.model_dump() if req.peak_spl_formula else None,
            sel_strike_formula=req.sel_strike_formula.model_dump() if req.sel_strike_formula else None,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))


class NoiseImpactExportRequest(NoiseImpactRequest):
    # keys of analysis/noise_impact.py's EXPORT_FORMATS, or its
    # PICTURE_FORMAT ("png", a map picture)
    format: Literal["shp", "gpkg", "png"] = "shp"
    # (hearing group, impact, metric) of the zones whose "without
    # mitigation" shape is shown on the map -- drawn in the map picture too
    show_without: list[tuple[str, str, str]] = []


# returns the same run's exceeded impact zones as a zipped Shapefile or GeoPackage download,
# or as a map picture (.png).
# used by useNoiseImpact.ts's handleExport, with the last Run's exact request body + format.
@app.post("/api/noise-impact/export")
def post_noise_impact_export(req: NoiseImpactExportRequest):
    try:
        filename, data = export_noise_impact(
            scenario=req.scenario.model_dump(),
            hearing_groups=req.hearing_groups,
            impact_types=req.impact_types,
            metrics=req.metrics,
            depth_range=req.depth_range,
            spl_peak=req.spl_peak,
            sel_single_strike=req.sel_single_strike,
            n_strikes_per_pile=req.n_strikes_per_pile,
            n_piles=req.n_piles,
            assessment_period_hours=req.assessment_period_hours,
            pairs=req.pairs,
            custom_thresholds=[c.model_dump() for c in req.custom_thresholds],
            mitigation=req.mitigation.model_dump() if req.mitigation else None,
            peak_spl_formula=req.peak_spl_formula.model_dump() if req.peak_spl_formula else None,
            sel_strike_formula=req.sel_strike_formula.model_dump() if req.sel_strike_formula else None,
            fmt=req.format,
            show_without=req.show_without,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))
    return Response(
        content=data,
        media_type="image/png" if filename.endswith(".png") else "application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# --- FEEDBACK ---

# Shared password for the /feedback-inbox page, set in the server's .env
# (never committed). Unset means the inbox is locked for everyone.
FEEDBACK_INBOX_PASSWORD = os.environ.get("FEEDBACK_INBOX_PASSWORD", "")


class FeedbackRequest(BaseModel):
    category: Literal["issue", "feature", "other"]
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    message: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    email: Annotated[str, StringConstraints(strip_whitespace=True, max_length=254)] | None = None


class FeedbackStatusRequest(BaseModel):
    status: Literal["new", "pending", "in_progress", "completed", "rejected"]


class FeedbackDeleteRequest(BaseModel):
    ids: Annotated[list[int], Field(min_length=1, max_length=1000)]


# Every admin route calls this first, with the X-Inbox-Password header.
# compare_digest takes the same time for any wrong guess (no timing hints).
def check_inbox_password(password: str | None):
    if not FEEDBACK_INBOX_PASSWORD:
        raise HTTPException(status_code=503, detail="Feedback inbox password is not configured on the server")
    if not password or not hmac.compare_digest(password.encode(), FEEDBACK_INBOX_PASSWORD.encode()):
        raise HTTPException(status_code=401, detail="Wrong password")


# saves one submission from the Feedback side panel -- open to everyone
@app.post("/api/feedback")
def post_feedback(req: FeedbackRequest):
    rows = query(
        """INSERT INTO feedback (category, title, message, email, status)
           VALUES (%s, %s, %s, %s, 'new')
           RETURNING id, created_at""",
        [req.category, req.title, req.message, req.email or None],
    )
    return rows[0]


# whether anything is still New, for the red dot on the map's Admin button --
# open to everyone, since the dot is for all visitors, so it returns nothing else
@app.get("/api/feedback/new")
def get_feedback_has_new():
    return query("SELECT EXISTS (SELECT 1 FROM feedback WHERE status = 'new') AS has_new")[0]


# lists every submission, newest first -- used by the /feedback-inbox page
@app.get("/api/feedback")
def get_feedback(x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    return query(
        """SELECT id, created_at, category, title, message, email, status, updated_at
           FROM feedback
           ORDER BY created_at DESC, id DESC"""
    )


# changes one submission's status from the /feedback-inbox page
@app.patch("/api/feedback/{feedback_id}")
def patch_feedback_status(feedback_id: int, req: FeedbackStatusRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    rows = query(
        """UPDATE feedback SET status = %s, updated_at = NOW()
           WHERE id = %s
           RETURNING id, status, updated_at""",
        [req.status, feedback_id],
    )
    if not rows:
        raise HTTPException(status_code=404, detail="Feedback not found")
    return rows[0]


# permanently deletes the ticked submissions from the /feedback-inbox page --
# one request for the whole selection, so it's all-or-nothing
@app.post("/api/feedback/delete")
def delete_feedback(req: FeedbackDeleteRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    rows = query("DELETE FROM feedback WHERE id = ANY(%s) RETURNING id", [req.ids])
    return {"deleted": [r["id"] for r in rows]}


# --- DISCLAIMER AND ABOUT TEXTS (Admin page, Disclaimer tab) ---

# How many saved versions of each text the Disclaimer tab lists (all are kept).
SITE_TEXT_HISTORY = 20


class SiteTextRequest(BaseModel):
    name: Literal["disclaimer", "about"]
    text: Annotated[str, StringConstraints(min_length=1, max_length=100000)]


# The newest saved text of each name, for the map's disclaimer popup and the
# About page -- open to everyone. A name never saved is null, and the page then
# uses the text built into it. So is a database without the table yet (the
# read-only test server never runs the start-up step that creates it).
@app.get("/api/site-texts")
def get_site_texts(response: Response):
    response.headers["Cache-Control"] = "no-store"
    try:
        rows = query(
            """SELECT DISTINCT ON (name) name, body, saved_at
               FROM site_texts
               ORDER BY name, saved_at DESC, id DESC"""
        )
    except psycopg2.errors.UndefinedTable:
        rows = []
    texts = {"disclaimer": None, "about": None, "reset": last_disclaimer_reset()}
    for r in rows:
        texts[r["name"]] = {"text": r["body"], "saved_at": r["saved_at"]}
    return texts


# The newest "ask everyone again" click, {id, reset_at}, or None if never
# clicked (or no table yet, as above).
def last_disclaimer_reset():
    try:
        rows = query("SELECT id, reset_at FROM disclaimer_resets ORDER BY id DESC LIMIT 1")
    except psycopg2.errors.UndefinedTable:
        return None
    return rows[0] if rows else None


# The last SITE_TEXT_HISTORY saves of each text, newest first (the first is
# the one shown) -- for the Disclaimer tab's editor and its Earlier versions.
@app.get("/api/admin/site-texts")
def get_site_text_history(x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    rows = query(
        """SELECT id, name, body, saved_at
           FROM (SELECT *, row_number() OVER (PARTITION BY name ORDER BY saved_at DESC, id DESC) AS n
                 FROM site_texts) t
           WHERE n <= %s
           ORDER BY name, saved_at DESC, id DESC""",
        [SITE_TEXT_HISTORY],
    )
    history: dict[str, list] = {"disclaimer": [], "about": []}
    for r in rows:
        history[r["name"]].append({"id": r["id"], "text": r["body"], "saved_at": r["saved_at"]})
    return {**history, "reset": last_disclaimer_reset()}


# Saves a new version of one text; it shows on the map and About page at once
# (and, as the text changed, the popup asks everyone to agree again).
@app.post("/api/admin/site-texts")
def post_site_text(req: SiteTextRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="The text is empty.")
    rows = query(
        "INSERT INTO site_texts (name, body) VALUES (%s, %s) RETURNING id, saved_at",
        [req.name, req.text],
    )
    return rows[0]


class SiteTextDeleteRequest(BaseModel):
    ids: Annotated[list[int], Field(min_length=1, max_length=1000)]


# Permanently deletes the ticked old versions from the Disclaimer tab. The
# newest version of each text is never deleted (it's the one shown; to change
# it, save a new one), so "deleted" may be shorter than "ids".
@app.post("/api/admin/site-texts/delete")
def delete_site_texts(req: SiteTextDeleteRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    rows = query(
        """DELETE FROM site_texts s
           WHERE s.id = ANY(%s)
             AND s.id <> (SELECT t.id FROM site_texts t WHERE t.name = s.name
                          ORDER BY t.saved_at DESC, t.id DESC LIMIT 1)
           RETURNING s.id""",
        [req.ids],
    )
    return {"deleted": [r["id"] for r in rows]}


# The Disclaimer tab's reset button: everyone, including people who already
# agreed, sees the popup again the next time they open the map. The texts
# don't change.
@app.post("/api/admin/disclaimer-reset")
def post_disclaimer_reset(x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    return query("INSERT INTO disclaimer_resets DEFAULT VALUES RETURNING id, reset_at")[0]


# --- SAVED SOUND MODEL RUNS (Admin page, Model runs tab) ---

# every finished or failed sound model run, newest first, with the disk space it takes
@app.get("/api/model-runs")
def get_model_runs(x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    return list_saved_sound_model_runs()


class ModelRunDeleteRequest(BaseModel):
    ids: Annotated[list[str], Field(min_length=1, max_length=1000)]


# deletes the ticked runs (both copies; see analysis/sound_model.py's delete_runs).
# Runs that are waiting or running are skipped, so "deleted" may be shorter than "ids".
@app.post("/api/model-runs/delete")
def delete_model_runs(req: ModelRunDeleteRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    return {"deleted": delete_sound_model_runs(req.ids)}


# --- PRESET SITES (Admin page, Model runs tab) ---
# The Scenario tab's Site list. A site's point, depth, frequency and date
# never change; only its name (see analysis/sound_model.py). Each change answers
# with the whole list, as GET does.

PresetName = Annotated[str, StringConstraints(min_length=1, max_length=200)]


class PresetSiteAddRequest(BaseModel):
    name: PresetName
    lat: float
    lon: float
    src_depth: float
    src_freq: float
    # the day of its model run, YYYY-MM-DD; none = the Scenario tab's default day
    date: str | None = None
    run: bool = False


class PresetSiteNameRequest(BaseModel):
    name: PresetName


class PresetSiteRenameRequest(BaseModel):
    name: PresetName
    new_name: PresetName


def _preset_site_change(change):
    """Run a change to the preset sites, with its errors as HTTP errors."""
    try:
        change()
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))


# the Site list with each site's run state (ready, running, failed, ...)
@app.get("/api/preset-sites")
def get_preset_sites(x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    return list_preset_sites()


# adds a site at the end of the list. With run, it also starts its model
# run; if that can't start (runner off, queue full) the site is still
# added and run_error says why.
@app.post("/api/preset-sites")
def post_preset_site(req: PresetSiteAddRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    _preset_site_change(lambda: add_preset_site(req.name, req.lat, req.lon, req.src_depth, req.src_freq,
                                                 req.date or list_scenario_options()["default_date"]))
    run_error = None
    if req.run:
        sites = list_preset_sites()
        try:
            run_preset_site(sites[-1]["name"])
        except RuntimeError as e:
            run_error = str(e)
    return {"sites": list_preset_sites(), "run_error": run_error}


# renames a site; its point, depth, frequency and date stay as they are
@app.post("/api/preset-sites/rename")
def post_preset_site_rename(req: PresetSiteRenameRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    _preset_site_change(lambda: rename_preset_site(req.name, req.new_name))
    return {"sites": list_preset_sites()}


# removes the site from the Site list; its runs stay, but are no longer
# kept from the clean-up by age
@app.post("/api/preset-sites/delete")
def post_preset_site_delete(req: PresetSiteNameRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    _preset_site_change(lambda: delete_preset_site(req.name))
    return {"sites": list_preset_sites()}


# moves the site to the top: the Scenario tab opens with it
@app.post("/api/preset-sites/first")
def post_preset_site_first(req: PresetSiteNameRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    _preset_site_change(lambda: move_preset_site_first(req.name))
    return {"sites": list_preset_sites()}


# starts the site's model run for the default day
@app.post("/api/preset-sites/run")
def post_preset_site_run(req: PresetSiteNameRequest, x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    _preset_site_change(lambda: run_preset_site(req.name))
    return {"sites": list_preset_sites()}


# --- USAGE ---

# Only the live site saves usage: the preview is for testing, and it shares this
# database with live. Each backend says which site it is with USAGE_SITE (set in
# the compose files); the preview and local test servers save nothing.
USAGE_SAVED = os.environ.get("USAGE_SITE") == "live"

# Days are counted in local (Atlantic) time, so "today" matches the clock here.
USAGE_TZ = "America/Halifax"


# One usage event. To count a new feature: add its name here and to UsageEvent
# in frontend/src/usage.ts, call trackUsage("<name>") where it is used, and add
# a label to FEATURE_GROUPS in frontend/src/AdminUsage.tsx.
class UsageRequest(BaseModel):
    visitor: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
    event: Literal[
        "visit", "vessel_track", "analyse", "all_traffic", "heat_map", "mooring_upload",
        "noise_vessel", "noise_wind", "noise_combined", "impact_run", "feedback_sent",
        "disclaimer_accepted",
    ]


# Who is on the live site right now, for the "online now" badge on the Usage
# tab: browser ID -> when its map page last said it was still open in a visible
# tab. Kept in memory only and never saved -- the live backend is one process,
# so a restart just starts from zero and fills back up within a minute.
ONLINE_WINDOW_S = 120
_online: dict[str, float] = {}
_online_lock = threading.Lock()


class HeartbeatRequest(BaseModel):
    visitor: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]


# "still here" from an open map page, about once a minute -- open to everyone;
# quietly skipped anywhere but the live site, like the usage counts
@app.post("/api/usage/heartbeat")
def post_usage_heartbeat(req: HeartbeatRequest):
    if USAGE_SAVED:
        now = time.monotonic()
        with _online_lock:
            _online[req.visitor] = now
            # forget anyone gone quiet, so this never grows
            for visitor, seen in list(_online.items()):
                if now - seen > ONLINE_WINDOW_S:
                    del _online[visitor]
    return {"ok": True}


# how many browsers had the map open in a visible tab in the last 2 minutes;
# null where it isn't counted (anywhere but the live site)
@app.get("/api/usage/online")
def get_usage_online(x_inbox_password: str | None = Header(None)):
    check_inbox_password(x_inbox_password)
    if not USAGE_SAVED:
        return {"online": None}
    now = time.monotonic()
    with _online_lock:
        return {"online": sum(1 for seen in _online.values() if now - seen <= ONLINE_WINDOW_S)}


# saves one visit or feature use -- open to everyone, since every visitor counts
# (admins too); quietly skipped anywhere but the live site
@app.post("/api/usage")
def post_usage(req: UsageRequest):
    if USAGE_SAVED:
        query(
            "INSERT INTO usage_events (site, visitor, event) VALUES ('live', %s, %s) RETURNING id",
            [req.visitor, req.event],
        )
    return {"ok": True}


# The Usage tab picks a time frame per chart: the last N days, or its own start
# and end days (both included). Above USAGE_WEEKLY_OVER_DAYS days, visits are
# shown per week instead of per day, since daily bars would be too thin to read.
USAGE_WEEKLY_OVER_DAYS = 90

# the usage rows (live site only) on local days start..end, as a subquery;
# the time bounds are on created_at itself so the index on it is used
USAGE_EVENTS_IN_RANGE = """
    SELECT (created_at AT TIME ZONE %(tz)s)::date AS day, visitor, event
    FROM usage_events
    WHERE site = 'live'
      AND created_at >= %(start)s::date::timestamp AT TIME ZONE %(tz)s
      AND created_at < (%(end)s::date + 1)::timestamp AT TIME ZONE %(tz)s"""


def usage_range(days: int, start: date | None, end: date | None) -> tuple[date, date, date]:
    """(start, end, today) for a time frame: the last `days` days, or start..end."""
    today = query("SELECT (NOW() AT TIME ZONE %s)::date AS d", [USAGE_TZ])[0]["d"]
    if start is None and end is None:
        return today - timedelta(days=days - 1), today, today
    if start is None or end is None:
        raise HTTPException(status_code=400, detail="Give both a start and an end day.")
    if start > end:
        raise HTTPException(status_code=400, detail="The start day is after the end day.")
    if start > today:
        raise HTTPException(status_code=400, detail="The start day is in the future.")
    return start, min(end, today), today


# visits and visitors (different browser IDs with any event) on days start..end
def usage_counts(start: date, end: date) -> dict:
    return query(
        f"""SELECT COUNT(*) FILTER (WHERE event = 'visit') AS visits, COUNT(DISTINCT visitor) AS visitors
        FROM ({USAGE_EVENTS_IN_RANGE}) ev""",
        {"tz": USAGE_TZ, "start": start, "end": end},
    )[0]


# the visits part of the Usage tab: the fixed today / last 7 days boxes, the
# totals for the chosen time frame, and visits per day (or per week, Monday to
# Sunday, cut at the ends of the time frame) for its chart
@app.get("/api/usage/visits")
def get_usage_visits(
    days: int = Query(30, ge=1, le=3660),
    start: date | None = Query(None),
    end: date | None = Query(None),
    x_inbox_password: str | None = Header(None),
):
    check_inbox_password(x_inbox_password)
    start, end, today = usage_range(days, start, end)
    per_day = query(
        f"""SELECT g::date AS day, COUNT(ev.visitor) AS visits
        FROM generate_series(%(start)s::date, %(end)s::date, INTERVAL '1 day') AS g
        LEFT JOIN ({USAGE_EVENTS_IN_RANGE}) ev ON ev.day = g::date AND ev.event = 'visit'
        GROUP BY g ORDER BY g""",
        {"tz": USAGE_TZ, "start": start, "end": end},
    )
    weekly = (end - start).days + 1 > USAGE_WEEKLY_OVER_DAYS
    bars: list[dict] = []
    for d in per_day:
        if not weekly or not bars or d["day"].weekday() == 0:
            bars.append({"start": d["day"], "end": d["day"], "visits": 0})
        bars[-1]["end"] = d["day"]
        bars[-1]["visits"] += d["visits"]
    return {
        "today": today,
        "start": start,
        "end": end,
        "step": "week" if weekly else "day",
        "today_counts": usage_counts(today, today),
        "week_counts": usage_counts(today - timedelta(days=6), today),
        "range_counts": usage_counts(start, end),
        "bars": bars,
    }


# the feature part of the Usage tab: per feature, how many visitors used it and
# how many times in the chosen time frame, and how many visitors there were
@app.get("/api/usage/features")
def get_usage_features(
    days: int = Query(30, ge=1, le=3660),
    start: date | None = Query(None),
    end: date | None = Query(None),
    x_inbox_password: str | None = Header(None),
):
    check_inbox_password(x_inbox_password)
    start, end, today = usage_range(days, start, end)
    features = query(
        f"""SELECT event, COUNT(DISTINCT visitor) AS visitors, COUNT(*) AS uses
        FROM ({USAGE_EVENTS_IN_RANGE}) ev
        WHERE event <> 'visit'
        GROUP BY event""",
        {"tz": USAGE_TZ, "start": start, "end": end},
    )
    return {
        "today": today,
        "start": start,
        "end": end,
        "visitors": usage_counts(start, end)["visitors"],
        "features": {f["event"]: {"visitors": f["visitors"], "uses": f["uses"]} for f in features},
    }
