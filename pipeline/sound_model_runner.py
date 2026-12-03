"""
Runs the sound propagation model for the noise impact app, one job at a
time.

Why this exists: a new pile location, date, source depth or frequency
needs a new run of the sound propagation model (run_model.py in
/tank/projects/csrf/soundpropagation_app, see its CHANGES.md). The
backend can't run it itself: it runs in a docker container that has no
Fortran library for CSnap, runs as root, has a small memory cap, and
(snap docker) can't see /tank at all. So the backend only drops a job file
into the app folder's queue, and this script, running on the host as a
normal user, does the run.

Two folders:
- app folder (--runs, default /home/shared/soundModelRuns): what the
  backend sees. queue/<job id>.json (jobs), runner_alive, and per run
  <job id>/status.json and <job id>/csnapOut/*.pik (the results the app
  reads, about 40-110 MB per run).
- work folder (--work, default <model folder>/app_runs on /tank): the full
  run, with its seafloor and ocean files and run.log, for checking a run
  by hand.

How it works:
- Every 2 s it takes the oldest job file in <runs>/queue/.
- It runs run_model.py into <work>/<job id>/ under
  `systemd-run --user --scope -p MemoryMax=...`, so a run that uses too
  much memory stops itself, not the server.
- While it runs, run_model.py's status.json (running / done / failed) is
  copied to <runs>/<job id>/status.json, so the backend can follow it.
  When it is done, csnapOut/ is copied over first, and status.json then
  points to that copy. When the run is killed before it can write
  "failed" (memory cap, time limit, Ctrl+C), this script writes it.
- The job file is removed once <runs>/<job id>/status.json exists, so the
  backend always sees either the job file or the status.
- Every few seconds it writes <runs>/runner_alive, so the backend can tell
  that someone is taking jobs (and which one is running).
- A job for a run that failed before (retry: true) moves the old folders
  to failed/ first.

Only the standard library is used: run it with any python3.

Commands (from the repo folder; keep it running, e.g. in tmux):
    python3 pipeline/sound_model_runner.py
    python3 pipeline/sound_model_runner.py --runs /home/shared/soundModelRuns \
        --work /tank/projects/csrf/soundpropagation_app/app_runs \
        --memory-max 12G --workers 12 --time-limit-min 30
Stop with Ctrl+C (or kill, i.e. SIGTERM). A run in progress is stopped
and marked failed.
"""

import argparse
import datetime as dt
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

MODEL_DIR = "/tank/projects/csrf/soundpropagation_app"
MODEL_PYTHON = "/tank/projects/csrf/soundpropagation/env/bin/python"
RUNS_DIR = "/home/shared/soundModelRuns"
WORK_DIR = f"{MODEL_DIR}/app_runs"
POLL_S = 2
# Same pattern as analysis/sound_model.py's run_id: never a path.
JOB_ID = re.compile(r"[0-9a-zA-Z_.\-]+")


def now() -> str:
    return dt.datetime.now().isoformat(timespec="seconds")


def log(msg: str) -> None:
    print(f"{now()}  {msg}", flush=True)


def read_json(path: str) -> dict | None:
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def write_json(path: str, data: dict) -> None:
    """Written in one go, so a reader never sees half a file."""
    tmp = f"{path}.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)


def heartbeat(runs: str, job: str | None, since: str) -> None:
    write_json(f"{runs}/runner_alive", {
        "pid": os.getpid(), "since": since, "updated": now(), "job": job,
    })


def mark_failed(run_dir: str, reason: str) -> None:
    """Write "failed" into a run's status.json, keeping what's there."""
    path = f"{run_dir}/status.json"
    status = read_json(path) or {}
    status.update(state="failed", step=None, error=reason, finished=now())
    write_json(path, status)


def fix_interrupted(runs: str) -> None:
    """A run still "running" when the runner starts was cut off by the
    last runner stopping (only one runner, one run at a time)."""
    for name in os.listdir(runs):
        status = read_json(f"{runs}/{name}/status.json")
        if status and status.get("state") == "running":
            mark_failed(f"{runs}/{name}", "RuntimeError: The run was cut off (the model runner stopped).")
            log(f"{name}: was cut off, marked failed")


def oldest_job(queue: str) -> str | None:
    names = [n for n in os.listdir(queue) if n.endswith(".json")]
    if not names:
        return None
    names.sort(key=lambda n: os.path.getmtime(f"{queue}/{n}"))
    return names[0]


def model_args(job: dict, out: str, workers: int) -> list[str]:
    """run_model.py's command line, from the job's checked values."""
    lat, lon = float(job["lat"]), float(job["lon"])
    day = dt.date.fromisoformat(job["date"])
    depth, freq = int(job["src_depth"]), int(job["freq"])
    return [
        f"{MODEL_DIR}/codes/run_model.py",
        "--lat", repr(lat), "--lon", repr(lon), "--date", day.isoformat(),
        "--src-depth", str(depth), "--freq", str(freq),
        "--name", "app", "--workers", str(workers), "--out", out,
    ]


def move_aside(folder: str, run_dir: str) -> str:
    """Move an old run folder into <folder>/failed/ (kept for checking)."""
    os.makedirs(f"{folder}/failed", exist_ok=True)
    moved = f"{folder}/failed/{os.path.basename(run_dir)}_{dt.datetime.now():%Y%m%dT%H%M%S}"
    os.rename(run_dir, moved)
    return moved


def copy_status(work_run: str, app_run: str) -> dict | None:
    """Copy the run's status.json to the app folder, unless it says done
    (see finish). Returns it."""
    status = read_json(f"{work_run}/status.json")
    if status and status.get("state") != "done":
        os.makedirs(app_run, exist_ok=True)
        write_json(f"{app_run}/status.json", status)
    return status


def finish(work_run: str, app_run: str) -> None:
    """After run_model.py ended: copy the results of a done run, then its
    status (pointing to the copy); copy a failed one's status."""
    status = read_json(f"{work_run}/status.json") or {}
    os.makedirs(app_run, exist_ok=True)
    if status.get("state") == "done":
        dst = f"{app_run}/csnapOut"
        if os.path.exists(dst):
            shutil.rmtree(dst)
        shutil.copytree(status["tl_folder"], dst)
        status["tl_folder"] = f"{dst}/"
        status["work_folder"] = work_run
    write_json(f"{app_run}/status.json", status)


def run_job(args, runs: str, work: str, job_file: str, since: str) -> None:
    queue = f"{runs}/queue"
    job_id = job_file[:-len(".json")]
    job_path = f"{queue}/{job_file}"
    if not JOB_ID.fullmatch(job_id):
        log(f"{job_file}: bad job name, removed")
        os.remove(job_path)
        return
    job = read_json(job_path)
    app_run, work_run = f"{runs}/{job_id}", f"{work}/{job_id}"
    if os.path.exists(app_run):
        old = read_json(f"{app_run}/status.json")
        if old and old.get("state") == "failed" and job and job.get("retry"):
            log(f"{job_id}: old failed run moved to {move_aside(runs, app_run)}")
        else:
            log(f"{job_id}: already has a run folder, job removed")
            os.remove(job_path)
            return
    if os.path.exists(work_run):
        log(f"{job_id}: old work folder moved to {move_aside(work, work_run)}")
    try:
        cmd = model_args(job or {}, work_run, args.workers)
    except (KeyError, TypeError, ValueError) as e:
        log(f"{job_id}: bad job file ({e}), removed")
        os.remove(job_path)
        return

    unit = f"soundmodel-{os.getpid()}-{int(time.time())}"
    full = [
        "systemd-run", "--user", "--scope", "--quiet", f"--unit={unit}",
        "-p", f"MemoryMax={args.memory_max}", "-p", "MemorySwapMax=0",
        MODEL_PYTHON, *cmd,
    ]
    log(f"{job_id}: started")
    heartbeat(runs, job_id, since)
    started = time.time()
    proc = subprocess.Popen(full, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE, text=True)
    reason = None
    try:
        while proc.poll() is None:
            if copy_status(work_run, app_run) and os.path.exists(job_path):
                os.remove(job_path)
            if time.time() - started > args.time_limit_min * 60:
                reason = f"RuntimeError: The run took longer than {args.time_limit_min:g} min and was stopped."
                subprocess.run(["systemctl", "--user", "stop", f"{unit}.scope"], check=False)
                proc.wait()
                break
            heartbeat(runs, job_id, since)
            time.sleep(POLL_S)
    except KeyboardInterrupt:
        subprocess.run(["systemctl", "--user", "stop", f"{unit}.scope"], check=False)
        proc.wait()
        os.makedirs(work_run, exist_ok=True)
        mark_failed(work_run, "RuntimeError: The run was cut off (the model runner stopped).")
        finish(work_run, app_run)
        if os.path.exists(job_path):
            os.remove(job_path)
        raise
    stderr = proc.stderr.read().strip() if proc.stderr else ""
    status = read_json(f"{work_run}/status.json")
    if not os.path.exists(work_run):
        # run_model.py never got as far as making its folder.
        os.makedirs(work_run)
        mark_failed(work_run, f"RuntimeError: The model did not start. {stderr[-300:]}")
    elif reason or not status or status.get("state") == "running":
        mark_failed(work_run, reason or (
            f"RuntimeError: The run stopped without finishing (exit code {proc.returncode}; "
            f"it may have run out of memory)."))
    try:
        finish(work_run, app_run)
    except OSError as e:
        mark_failed(work_run, f"RuntimeError: Copying the results for the app failed ({e}).")
        finish(work_run, app_run)
    if os.path.exists(job_path):
        os.remove(job_path)
    final = read_json(f"{app_run}/status.json") or {}
    log(f"{job_id}: {final.get('state')} in {time.time() - started:.0f} s"
        + (f" ({final.get('error')})" if final.get("state") == "failed" else ""))


def stop_on_signal(signum, frame):
    raise KeyboardInterrupt


def main() -> None:
    # Set both by hand: a process started in the background by a script
    # ignores SIGINT, and SIGTERM would otherwise end it without stopping
    # the model run, which lives on in its systemd scope.
    signal.signal(signal.SIGINT, stop_on_signal)
    signal.signal(signal.SIGTERM, stop_on_signal)
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--runs", default=RUNS_DIR, help=f"app folder (default {RUNS_DIR})")
    p.add_argument("--work", default=WORK_DIR, help=f"work folder (default {WORK_DIR})")
    p.add_argument("--memory-max", default="12G", help="memory cap per run (default 12G)")
    p.add_argument("--workers", type=int, default=12, help="run_model.py workers (default 12)")
    p.add_argument("--time-limit-min", type=float, default=30, help="stop a run after this long (default 30)")
    args = p.parse_args()

    runs, work = os.path.abspath(args.runs), os.path.abspath(args.work)
    queue = f"{runs}/queue"
    for folder in (queue, work):
        if not os.path.isdir(folder):
            sys.exit(f"{folder} does not exist. Make it first (see pipeline/README.md).")
    since = now()
    fix_interrupted(runs)
    log(f"Waiting for jobs in {queue}")
    while True:
        heartbeat(runs, None, since)
        job_file = oldest_job(queue)
        if job_file:
            run_job(args, runs, work, job_file, since)
        else:
            time.sleep(POLL_S)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        log("Stopped")
