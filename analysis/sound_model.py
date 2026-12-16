"""The sound propagation model runs behind the noise-impact zones: which
settings a user may pick, and finding, requesting and reading runs.

A "scenario" is where and when the pile is driven: source lat/lon, the day
of ocean conditions, source depth and frequency. Each scenario needs one
run of the sound propagation model (run_model.py in
/tank/projects/csrf/soundpropagation_app, see its CHANGES.md), which gives
the transmission loss along lines out from the pile. The noise-impact
package (analysis/noise_impact.py) reads that run's files.

This backend never runs the model itself. It writes a job file into
<RUNS_DIR>/queue/, and pipeline/sound_model_runner.py, running on the host,
does the run and keeps <RUNS_DIR>/<run id>/status.json up to date, with the
results in <RUNS_DIR>/<run id>/csnapOut/ once it's done (see that script
for why, and for where the full run is kept). A finished run is kept, so
the same scenario later needs no new run.

Limits for now: the ocean data has only January 2022
(/tank/data/gloryDaily/2022/01), and the seafloor file covers 113-38 W,
22.5-55.8 N. The model itself checks the point (land, outside the data,
too shallow, source below the seafloor) and fails the run with a message
if it's not usable. To allow more dates, add the ocean files and widen
DATE_RANGE.

Preset sites (the Scenario tab's Site list) live in <RUNS_DIR>/presets.json,
edited on the Admin page (Model runs tab). Live and preview share that file
and the runs folder. A site's own run (on the site's date) is never deleted
for age while the site exists (see pipeline/sound_model_runner.py).
"""

import fcntl
import json
import math
import os
import re
import shutil
import threading
import time
from contextlib import contextmanager
from datetime import date, datetime

from scipy.io import netcdf_file  # type: ignore

from bathymetry import BATHY_DIRS  # type: ignore

# Under /home: the backend's snap docker can't mount /tank.
RUNS_DIR = os.environ.get("SOUND_MODEL_RUNS_DIR", "/home/shared/soundModelRuns")
QUEUE_DIR = os.path.join(RUNS_DIR, "queue")
# Written by the runner: the disk space of each run's full copy on /tank,
# which this backend can't see (Admin page, Model runs tab).
WORK_SIZES_FILE = os.path.join(RUNS_DIR, "work_sizes.json")
# <run id>.delete in the queue asks the runner to delete that run's full
# copy on /tank (the job files there end in .json).
DELETE_SUFFIX = ".delete"
# <run id>/last_used: its time is when the run's zones were last shown or
# downloaded (tl_model_values). The runner deletes runs not used for
# keep_days, except preset sites, and failed runs keep_failed_days after
# they failed. It puts both numbers in runner_alive; these are its
# defaults, for when it isn't running.
LAST_USED_FILE = "last_used"
KEEP_DAYS, KEEP_FAILED_DAYS = 90, 7
# The preset sites (the Scenario tab's Site list, first = the one it opens
# with), edited on the Admin page's Model runs tab: a list of {name, lat,
# lon, src_depth, src_freq, date}. In the runs folder so preview and live share
# it, and so the runner can read it: runs at these points are never
# deleted by age.
PRESETS_FILE = os.path.join(RUNS_DIR, "presets.json")
PRESET_NAME_MAX = 40
# The Site list's own entry for any other point (useNoiseImpact.ts's
# CUSTOM_SITE): no preset may take this name.
CUSTOM_NAME = "Custom point"

# The model's seafloor file (/tank/data/bathymetry/topo15_try.nc, 15 arc-
# second grid, 113-38 W, 22.5-55.8 N), copied into the folders in
# BATHY_DIRS because the backend can't see /tank. Not the app's own depth
# files (analysis/bathymetry.py): those cover less, and the model never
# uses them.
SEAFLOOR_FILE = "topo15_try.nc"
# run_model.py refuses points closer than this to the file's edges, so the
# lines from the point stay inside it.
SEAFLOOR_MARGIN_LAT, SEAFLOOR_MARGIN_LON = 1.5, 2.5

# The days with ocean data (see module docstring).
DATE_RANGE = (date(2022, 1, 1), date(2022, 1, 31))
# The Scenario tab's starting date, and the date of preset sites saved
# before sites had their own (the runner's PRESET_DATE must match).
DEFAULT_DATE = date(2022, 1, 15)
# Whole numbers only: run_model.py takes whole metres and Hz. CSnap gets
# slower as frequency and water depth go up (1000 Hz at French Bank: 46 s;
# 100 Hz in 2,756 m of water: 3.8 min), so higher ones are left out until
# they have been tried.
FREQ_RANGE_HZ = (10, 1000)
SRC_DEPTH_RANGE_M = (1, 1000)
# Lat/lon are rounded to this many decimals (about 1 m), so the same point
# typed twice reuses the same run.
LATLON_DECIMALS = 5
# The runner writes runner_alive every 2 s; older than this = not running.
RUNNER_STALE_S = 30
# More waiting jobs than this are refused.
MAX_QUEUE = 10

# The preset sites before any were edited: written to PRESETS_FILE when it
# doesn't exist yet. Their settings are the ones the model's first test runs used.
DEFAULT_PRESET_SITES = [
    dict(name="French Bank", lat=44.6143972, lon=-61.477536, src_depth=135, src_freq=100,
         date=DEFAULT_DATE.isoformat()),
    dict(name="Sydney Bight", lat=46.522622222222225, lon=-59.82201388888889, src_depth=45, src_freq=100,
         date=DEFAULT_DATE.isoformat()),
]
_presets_lock = threading.Lock()


def _valid_presets(data) -> list[dict] | None:
    """PRESETS_FILE's list, or None if it isn't one (missing, or the
    older {name: [lat, lon]} file). A site saved without a date (before
    sites had one) is on DEFAULT_DATE."""
    if not isinstance(data, list):
        return None
    try:
        return [dict(name=str(p["name"]), lat=float(p["lat"]), lon=float(p["lon"]),
                     src_depth=int(p["src_depth"]), src_freq=int(p["src_freq"]),
                     date=date.fromisoformat(str(p.get("date") or DEFAULT_DATE.isoformat())).isoformat())
                for p in data]
    except (KeyError, TypeError, ValueError):
        return None


def preset_sites() -> list[dict]:
    """The preset sites, in the Site list's order."""
    try:
        with open(PRESETS_FILE) as f:
            sites = _valid_presets(json.load(f))
    except (OSError, ValueError):
        sites = None
    return sites if sites is not None else [dict(p) for p in DEFAULT_PRESET_SITES]


# Writes the preset list in one go (temp file + rename), so a reader never
# sees half a file.
def _write_presets(sites: list[dict]) -> None:
    tmp = f"{PRESETS_FILE}.tmp"
    with open(tmp, "w") as f:
        json.dump(sites, f, indent=2)
    # Readable by the runner (this backend runs as root in its container).
    os.chmod(tmp, 0o644)
    os.replace(tmp, PRESETS_FILE)


@contextmanager
def _editing_presets():
    """The preset list to change in place; written when the block ends
    without an error. Locked, as preview and live share the file."""
    with _presets_lock, open(f"{PRESETS_FILE}.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        sites = preset_sites()
        yield sites
        _write_presets(sites)


# On backend start: writes DEFAULT_PRESET_SITES to presets.json if the file
# is missing or broken, so the runner always has a list to keep runs by.
def _start_presets_file() -> None:
    try:
        with open(PRESETS_FILE) as f:
            if _valid_presets(json.load(f)) is not None:
                return
    except (OSError, ValueError):
        pass
    try:
        with _editing_presets():
            pass  # writes the defaults
    except OSError:
        pass  # no runs folder (e.g. a dev setup without the model)


_start_presets_file()


def list_scenario_options() -> dict:
    """The Scenario tab's sites, limits and starting date."""
    return {
        "sites": {p["name"]: {k: p[k] for k in ("lat", "lon", "src_depth", "src_freq", "date")}
                  for p in preset_sites()},
        "date_range": [d.isoformat() for d in DATE_RANGE],
        "default_date": DEFAULT_DATE.isoformat(),
        "freq_range_hz": list(FREQ_RANGE_HZ),
        "src_depth_range_m": list(SRC_DEPTH_RANGE_M),
    }


def normalize(scenario: dict) -> dict:
    """Checked and rounded scenario values, or ValueError with a message
    for the user. `name` (a preset site's name, or None) is only a label."""
    try:
        lat = round(float(scenario["lat"]), LATLON_DECIMALS)
        lon = round(float(scenario["lon"]), LATLON_DECIMALS)
        src_depth = float(scenario["src_depth"])
        src_freq = float(scenario["src_freq"])
        day = date.fromisoformat(str(scenario["date"]))
    except (KeyError, TypeError, ValueError):
        raise ValueError("Location, date, source depth and frequency must all be filled in.")
    if not (math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValueError("The location is not a valid latitude and longitude.")
    if not DATE_RANGE[0] <= day <= DATE_RANGE[1]:
        raise ValueError(f"Date must be from {DATE_RANGE[0]} to {DATE_RANGE[1]}.")
    for value, (low, high), what, unit in (
        (src_depth, SRC_DEPTH_RANGE_M, "Source depth", "m"),
        (src_freq, FREQ_RANGE_HZ, "Frequency", "Hz"),
    ):
        if value != int(value) or not low <= value <= high:
            raise ValueError(f"{what} must be a whole number from {low} to {high} {unit}.")
    name = scenario.get("name")
    return dict(
        name=name if any(p["name"] == name for p in preset_sites()) else None,
        lat=lat, lon=lon, date=day, src_depth=int(src_depth), src_freq=int(src_freq),
    )


def run_id(s: dict) -> str:
    """Folder (and job file) name for a normalized scenario."""
    return (f"{s['lat']:.{LATLON_DECIMALS}f}_{s['lon']:.{LATLON_DECIMALS}f}_"
            f"{s['date']:%Y%m%d}_{s['src_depth']}m_{s['src_freq']}Hz")


_seafloor_lock = threading.Lock()
_seafloor: dict | None = None


def seafloor_depth(lat: float, lon: float) -> float | None:
    """Water depth (m) at lat/lon as the model sees it: the nearest point
    of its seafloor file, as run_model.py's water_depth_at does. 0 or less
    = land. None when the model refuses the point as outside its seafloor
    data. FileNotFoundError if the file isn't in any BATHY_DIRS folder."""
    global _seafloor
    with _seafloor_lock:
        if _seafloor is None:
            folder = next((d for d in BATHY_DIRS if os.path.isfile(os.path.join(d, SEAFLOOR_FILE))), None)
            if folder is None:
                raise FileNotFoundError(f"{SEAFLOOR_FILE} not found in {BATHY_DIRS}")
            f = netcdf_file(os.path.join(folder, SEAFLOOR_FILE), "r", mmap=True)
            _seafloor = {
                "lat": f.variables["lat"][:].copy(),
                "lon": f.variables["lon"][:].copy(),
                "z": f.variables["z"],
            }
    lats, lons = _seafloor["lat"], _seafloor["lon"]
    if not (lats.min() + SEAFLOOR_MARGIN_LAT <= lat <= lats.max() - SEAFLOOR_MARGIN_LAT
            and lons.min() + SEAFLOOR_MARGIN_LON <= lon <= lons.max() - SEAFLOOR_MARGIN_LON):
        return None
    z = float(_seafloor["z"][abs(lats - lat).argmin(), abs(lons - lon).argmin()])
    return None if math.isnan(z) else round(-z, 1)


def _read_json(path: str) -> dict | None:
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _runner() -> dict | None:
    """The runner's heartbeat, or None when it isn't running."""
    path = os.path.join(RUNS_DIR, "runner_alive")
    try:
        if time.time() - os.path.getmtime(path) > RUNNER_STALE_S:
            return None
    except OSError:
        return None
    return _read_json(path) or {}


def _running(runner: dict | None) -> tuple[list[str], int]:
    """Job ids the runner is running, and how many it runs at once. An
    older runner (one run at a time) only writes "job"."""
    if not runner:
        return [], 0
    if "jobs" in runner:
        return list(runner["jobs"] or []), int(runner.get("slots") or 1)
    return ([runner["job"]] if runner.get("job") else []), 1


def _queued() -> list[str]:
    """Waiting job ids, oldest first."""
    try:
        names = [n for n in os.listdir(QUEUE_DIR) if n.endswith(".json")]
    except OSError:
        return []
    names.sort(key=lambda n: os.path.getmtime(os.path.join(QUEUE_DIR, n)))
    return [n[:-len(".json")] for n in names]


def _user_error(error: str | None) -> str:
    """run_model.py writes "<Exception type>: <message>". Its own checks
    (land, too shallow, ...) raise ValueError with a message for the user;
    anything else is an unexpected failure."""
    if not error:
        return "The model run failed."
    kind, _, message = error.partition(": ")
    if kind in ("ValueError", "RuntimeError") and message:
        return message
    return f"The model run failed ({error[:200]})."


def run_status(scenario: dict) -> dict:
    """Where this scenario's model run stands:

        {"state": "ready" | "running" | "queued" | "failed" | "none",
         "step": the running step (checks, seafloor, ocean, csnap) or None,
         "ahead": runs that must end before this one starts (queued
                  only; 0 = it starts within a few seconds),
         "error": message (failed only),
         "runner_ok": whether the runner is taking jobs,
         "elapsed_s": seconds it has been running (from the model's start
                      time) or waiting (since it was queued); None
                      otherwise or when unknown}
    """
    s = normalize(scenario)
    rid = run_id(s)
    runner = _runner()
    out = {"state": "none", "step": None, "ahead": None, "error": None, "runner_ok": runner is not None,
           "elapsed_s": None}
    status = _read_json(os.path.join(RUNS_DIR, rid, "status.json"))
    if status:
        state = status.get("state")
        if state == "done":
            out["state"] = "ready"
        elif state == "failed":
            out.update(state="failed", error=_user_error(status.get("error")))
        elif state == "running":
            # A runner that stopped mid-run marks it failed when it starts
            # again; until then, say so instead of "running" forever.
            if runner is None:
                out.update(state="failed", error="The run was cut off (the model runner stopped).")
            else:
                out.update(state="running", step=status.get("step"),
                           elapsed_s=_running_seconds(status, runner))
    running, slots = _running(runner)
    if rid in running and out["state"] == "none":
        # Taken by the runner, before the model has written its first status.
        out["state"] = "running"
        return out
    # A running job's file stays in the queue until its status.json exists.
    waiting = [q for q in _queued() if q not in running]
    if rid in waiting and out["state"] in ("none", "failed"):
        free = max(0, slots - len(running))
        out.update(state="queued", error=None, ahead=max(0, waiting.index(rid) + 1 - free),
                   elapsed_s=_waiting_seconds(rid))
    return out


def _running_seconds(status: dict, runner: dict) -> int | None:
    """How long a run has been going. The model writes "started" and the
    runner "updated" in the host's local time, without a time zone (this
    backend's clock may be in another), so the two are compared with each
    other, plus the time since the runner last wrote its heartbeat."""
    try:
        started = datetime.fromisoformat(status["started"])
        updated = datetime.fromisoformat(runner["updated"])
        since_beat = time.time() - os.path.getmtime(os.path.join(RUNS_DIR, "runner_alive"))
    except (KeyError, TypeError, ValueError, OSError):
        return None
    return max(0, round((updated - started).total_seconds() + since_beat))


def _waiting_seconds(rid: str) -> int | None:
    """How long a job has been in the queue (its job file's time)."""
    try:
        return max(0, round(time.time() - os.path.getmtime(os.path.join(QUEUE_DIR, f"{rid}.json"))))
    except OSError:
        return None


def request_run(scenario: dict) -> dict:
    """Queue a model run for this scenario unless it's ready, running or
    already queued (a failed one is tried again), then return run_status."""
    s = normalize(scenario)
    current = run_status(scenario)
    if current["state"] in ("ready", "running", "queued"):
        return current
    if not current["runner_ok"]:
        raise RuntimeError("The model runner is not running, so new model runs can't start.")
    running, _ = _running(_runner())
    if len([q for q in _queued() if q not in running]) >= MAX_QUEUE:
        raise RuntimeError("Too many model runs are waiting. Try again later.")
    job = {
        "lat": s["lat"], "lon": s["lon"], "date": s["date"].isoformat(),
        "src_depth": s["src_depth"], "freq": s["src_freq"],
        "retry": current["state"] == "failed",
    }
    rid = run_id(s)
    tmp = os.path.join(QUEUE_DIR, f".{rid}.tmp")
    with open(tmp, "w") as f:
        json.dump(job, f)
    # Readable by the runner, which runs as a normal user (this backend
    # runs as root in its container).
    os.chmod(tmp, 0o644)
    os.replace(tmp, os.path.join(QUEUE_DIR, f"{rid}.json"))
    return run_status(scenario)


# A run folder's name (run_id); other folders (queue, failed) don't match.
_RUN_ID = re.compile(r"^(-?\d+\.\d+)_(-?\d+\.\d+)_(\d{8})_(\d+)m_(\d+)Hz$")


def list_finished_runs() -> list[dict]:
    """Every done run, as the scenario values that find it again (from its
    folder name, so normalize + run_id give back the same folder). For the
    Scenario tab's "Show finished runs on map"."""
    try:
        names = os.listdir(RUNS_DIR)
    except OSError:
        return []
    runs = []
    for name in names:
        m = _RUN_ID.match(name)
        if not m:
            continue
        status = _read_json(os.path.join(RUNS_DIR, name, "status.json"))
        if not status or status.get("state") != "done":
            continue
        lat, lon, day, depth, freq = m.groups()
        runs.append(dict(
            lat=float(lat), lon=float(lon), date=f"{day[:4]}-{day[4:6]}-{day[6:]}",
            src_depth=int(depth), src_freq=int(freq),
        ))
    runs.sort(key=lambda r: (r["date"], r["src_depth"], r["src_freq"]))
    return runs


def _disk_bytes(folder: str) -> int:
    """Disk space a folder takes (as du counts it)."""
    total = 0
    for root, _, files in os.walk(folder):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_blocks * 512
            except OSError:
                pass
    return total


def _busy_runs() -> set[str]:
    """Run ids that are waiting or running: these can't be deleted."""
    running, _ = _running(_runner())
    return set(running) | set(_queued())


def _saved_run_status(rid: str, busy: set[str]) -> dict | None:
    """A finished or failed run's status.json; None for anything else
    (not a run id, waiting, running, or not there)."""
    if not _RUN_ID.match(rid) or rid in busy:
        return None
    status = _read_json(os.path.join(RUNS_DIR, rid, "status.json"))
    if not status or status.get("state") not in ("done", "failed"):
        return None
    return status


def _mtime(path: str) -> float | None:
    try:
        return os.path.getmtime(path)
    except OSError:
        return None


def list_saved_runs() -> list[dict]:
    """Every finished or failed run, newest first, for the Admin page's
    Model runs tab, without the preset sites' own runs (those are shown,
    and only deleted, with their site). size_bytes = the results copy here
    plus the full copy on /tank (0 for that part until the runner has
    reported it). last_used and delete_at are Unix times: when its zones
    were last shown (None before the runner has started the clock), and
    when the runner deletes it for age (None: never, i.e. clean-up off)."""
    try:
        names = os.listdir(RUNS_DIR)
    except OSError:
        return []
    busy = _busy_runs()
    work_sizes = _read_json(WORK_SIZES_FILE) or {}
    runner = _runner() or {}
    keep_days = runner.get("keep_days", KEEP_DAYS)
    keep_failed_days = runner.get("keep_failed_days", KEEP_FAILED_DAYS)
    presets = preset_run_ids()
    runs = []
    for name in names:
        if name in presets:
            continue
        status = _saved_run_status(name, busy)
        if status is None:
            continue
        lat, lon, day, depth, freq = _RUN_ID.match(name).groups()
        failed = status["state"] == "failed"
        last_used = None if failed else _mtime(os.path.join(RUNS_DIR, name, LAST_USED_FILE))
        # The same rule as the runner's clean_up: a failed run counts from
        # when it failed, a done one from its last use.
        start, days = ((_mtime(os.path.join(RUNS_DIR, name, "status.json")), keep_failed_days) if failed
                       else (last_used, keep_days))
        delete_at = None if not days or start is None else start + days * 86400
        runs.append(dict(
            id=name, lat=float(lat), lon=float(lon), date=f"{day[:4]}-{day[4:6]}-{day[6:]}",
            src_depth=int(depth), src_freq=int(freq), state=status["state"],
            made=status.get("finished") or status.get("started"),
            size_bytes=_disk_bytes(os.path.join(RUNS_DIR, name)) + int(work_sizes.get(name) or 0),
            last_used=last_used, delete_at=delete_at,
        ))
    runs.sort(key=lambda r: r["made"] or "", reverse=True)
    return runs


def delete_runs(ids: list[str]) -> list[str]:
    """Delete finished or failed runs: the results copy here at once, and
    the full copy on /tank through the runner (a <run id>.delete file in
    the queue). Ids that aren't a finished or failed run, or are waiting
    or running, are skipped, and so are the preset sites' own runs.
    Returns the ids deleted."""
    busy = _busy_runs()
    presets = preset_run_ids()
    deleted = []
    for rid in dict.fromkeys(ids):
        if rid in presets or _saved_run_status(rid, busy) is None:
            continue
        # The runner's request first, so the /tank copy is never left
        # behind without one.
        tmp = os.path.join(QUEUE_DIR, f".{rid}{DELETE_SUFFIX}.tmp")
        with open(tmp, "w") as f:
            f.write("")
        os.chmod(tmp, 0o644)
        os.replace(tmp, os.path.join(QUEUE_DIR, f"{rid}{DELETE_SUFFIX}"))
        shutil.rmtree(os.path.join(RUNS_DIR, rid))
        deleted.append(rid)
    return deleted


def _mark_used(rid: str) -> None:
    """Set the run's last_used time to now (see LAST_USED_FILE). Never
    stops the zones from being shown."""
    path = os.path.join(RUNS_DIR, rid, LAST_USED_FILE)
    try:
        try:
            os.utime(path)
        except FileNotFoundError:
            with open(path, "a"):
                pass
            os.chmod(path, 0o644)
    except OSError:
        pass


def tl_model_values(scenario: dict) -> dict:
    """The noise-impact package's TLModelParams values (all but
    model_name) for a scenario whose run is done; ValueError otherwise.
    The source point is the one the model used: run_model.py moves a point
    that sits exactly on an ocean grid line by about 1 m."""
    s = normalize(scenario)
    rid = run_id(s)
    status = _read_json(os.path.join(RUNS_DIR, rid, "status.json"))
    if not status or status.get("state") != "done":
        raise ValueError("The sound model has not been run for these settings yet. Press Run to start it.")
    _mark_used(rid)
    lat, lon = status.get("point_used") or (s["lat"], s["lon"])
    return dict(
        data_folder=status["tl_folder"],
        src_freq=s["src_freq"], src_depth=s["src_depth"],
        src_lon=lon, src_lat=lat, noise_date=s["date"],
    )


# --- Preset sites (Admin page, Model runs tab) ---
# A site's point, depth, frequency and date never change once it is added,
# so a name always means the same run; only the name can be changed. For a
# new point or date, add a new site (rename the old one first to reuse its
# name).


def _point(p: dict) -> tuple[float, float]:
    """A site's point as in run ids, which is how runs are matched to it."""
    return round(p["lat"], LATLON_DECIMALS), round(p["lon"], LATLON_DECIMALS)


def preset_run_ids() -> set[str]:
    """The run id of each preset site's own run (its point, depth and
    frequency on its date). These are kept until the site is deleted,
    and the runner's clean-up skips the same ids."""
    return {run_id(dict(lat=_point(p)[0], lon=_point(p)[1], date=date.fromisoformat(p["date"]),
                        src_depth=int(p["src_depth"]), src_freq=int(p["src_freq"])))
            for p in preset_sites()}


def _preset_scenario(p: dict) -> dict:
    """The site's own run, shown in the Preset sites section: on its date."""
    return dict(name=p["name"], lat=p["lat"], lon=p["lon"], date=p["date"],
                src_depth=p["src_depth"], src_freq=p["src_freq"])


def list_presets() -> list[dict]:
    """The preset sites in order, each with its own run's state
    (run_status: ready, running, queued, failed or none), error, step and
    how long it has been running or waiting."""
    out = []
    for p in preset_sites():
        status = run_status(_preset_scenario(p))
        out.append(dict(p, run=status["state"], run_error=status["error"],
                        run_step=status["step"], run_seconds=status["elapsed_s"]))
    return out


def _clean_name(name: str, sites: list[dict], keep: str | None = None) -> str:
    """Spaces tidied; ValueError if empty, too long or taken (by a site
    other than `keep`, the one being renamed)."""
    name = " ".join(str(name).split())
    if not name:
        raise ValueError("Give the site a name.")
    if len(name) > PRESET_NAME_MAX:
        raise ValueError(f"The name can be at most {PRESET_NAME_MAX} characters.")
    if name.casefold() == CUSTOM_NAME.casefold():
        raise ValueError(f'"{CUSTOM_NAME}" is used by the Site list.')
    for p in sites:
        if p["name"].casefold() == name.casefold() and p["name"] != keep:
            raise ValueError(f"There is already a site called {p['name']}.")
    return name


# Index of the site with this name; LookupError (HTTP 404) if there is none.
# rename/delete/move below all use it.
def _find(sites: list[dict], name: str) -> int:
    for i, p in enumerate(sites):
        if p["name"] == name:
            return i
    raise LookupError(f"There is no site called {name}.")


def add_preset(name: str, lat, lon, src_depth, src_freq, day) -> None:
    """Add a site at the end of the list; ValueError with a message for
    the admin if its values can't be run or clash with another site.
    day: its run's date, YYYY-MM-DD (within DATE_RANGE)."""
    s = normalize(dict(lat=lat, lon=lon, date=day, src_depth=src_depth, src_freq=src_freq))
    # The model's own checks, so a site is never one that can't run.
    try:
        water = seafloor_depth(s["lat"], s["lon"])
    except FileNotFoundError:
        water = math.inf  # no seafloor file here (dev): the model checks
    if water is None:
        raise ValueError("Point is outside the seafloor data area.")
    if water <= 0:
        raise ValueError("Point is on land.")
    if water <= 10:
        raise ValueError("The water is too shallow here (10 m or less).")
    if s["src_depth"] >= water:
        raise ValueError(f"Source is at or below the seafloor here ({water:.0f} m).")
    with _editing_presets() as sites:
        site = dict(name=_clean_name(name, sites), lat=s["lat"], lon=s["lon"],
                    src_depth=s["src_depth"], src_freq=s["src_freq"], date=s["date"].isoformat())
        for p in sites:
            if _point(p) == _point(site):
                raise ValueError(f"{p['name']} is already at this point.")
        sites.append(site)


def rename_preset(name: str, new_name: str) -> None:
    with _editing_presets() as sites:
        i = _find(sites, name)
        sites[i]["name"] = _clean_name(new_name, sites, keep=name)


def delete_preset(name: str) -> None:
    with _editing_presets() as sites:
        del sites[_find(sites, name)]


def move_preset_first(name: str) -> None:
    with _editing_presets() as sites:
        sites.insert(0, sites.pop(_find(sites, name)))


def run_preset(name: str) -> None:
    """Start the site's own run (request_run; RuntimeError when
    the runner is off or the queue is full)."""
    sites = preset_sites()
    request_run(_preset_scenario(sites[_find(sites, name)]))
