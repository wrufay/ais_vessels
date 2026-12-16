"""
Runs the sound propagation model for the noise impact app, up to 2 jobs
at a time (--parallel).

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
- Every 2 s, while fewer than --parallel runs are going, it starts the
  oldest job file in <runs>/queue/ that isn't running yet.
- Each run is run_model.py into <work>/<job id>/ under
  `systemd-run --user --scope -p MemoryMax=...`, so a run that uses too
  much memory stops itself, not the server. Memory depends on the place:
  about 3 GB on the shelf (French Bank), 8.2 GB at Sydney Bight, whose
  lines cross the deep Laurentian Channel. So the cap is 12 GB, and 2 runs
  at once use at most 24 GB.
- A run stopped by that cap is tried once more with --retry-workers
  (default 6) model workers: fewer lines at once need less memory (Sydney
  Bight: 4.5 GB), but the run takes longer (51 s instead of 33 s).
- While it runs, run_model.py's status.json (running / done / failed) is
  copied to <runs>/<job id>/status.json, so the backend can follow it.
  When it is done, csnapOut/ is copied over first, and status.json then
  points to that copy. When the run is killed before it can write
  "failed" (memory cap, time limit, Ctrl+C), this script writes it.
- The job file is removed once <runs>/<job id>/status.json exists, so the
  backend always sees either the job file or the status.
- Every few seconds it writes <runs>/runner_alive, so the backend can tell
  that someone is taking jobs, which ones are running ("jobs") and how
  many can run at once ("slots").
- A job for a run that failed before (retry: true) moves the old folders
  to failed/ first.
- Deleting runs (Admin page, Model runs tab): the backend deletes the
  results copy itself and drops <runs>/queue/<job id>.delete. This script
  then deletes the full run in the work folder, unless the run was made
  again in the meantime. It also writes <runs>/work_sizes.json (disk space
  of each full run), as the backend can't see the work folder.
- Clean-up by age, about once an hour: a done run not used for
  --keep-days (default 90) is deleted, both copies. "Used" = its zones
  were shown or downloaded: the backend then sets the time of
  <runs>/<job id>/last_used. A run without that file gets one with
  today's time, so its 90 days start then. Each preset site's own run
  (<runs>/presets.json, kept by the backend and edited on the Admin page;
  the site's point, depth and frequency on its date) is kept until the
  site is deleted, and nothing is deleted for age without that file. A failed run is deleted
  --keep-failed-days (default 7) after it failed. 0 turns either off.

Only the standard library is used: run it with any python3.

Commands (from the repo folder; keep it running, e.g. in tmux):
    python3 pipeline/sound_model_runner.py
    python3 pipeline/sound_model_runner.py --runs /home/shared/soundModelRuns \
        --work /tank/projects/csrf/soundpropagation_app/app_runs \
        --parallel 2 --memory-max 12G --workers 12 --retry-workers 6 \
        --time-limit-min 30
Stop with Ctrl+C (or kill, i.e. SIGTERM). Runs in progress are stopped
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
import tempfile
import time

MODEL_DIR = "/tank/projects/csrf/soundpropagation_app"
MODEL_PYTHON = "/tank/projects/csrf/soundpropagation/env/bin/python"
RUNS_DIR = "/home/shared/soundModelRuns"
WORK_DIR = f"{MODEL_DIR}/app_runs"
POLL_S = 2
# Same pattern as analysis/sound_model.py's run_id: never a path.
JOB_ID = re.compile(r"[0-9a-zA-Z_.\-]+")
# Same as analysis/sound_model.py's DELETE_SUFFIX.
DELETE_SUFFIX = ".delete"
# Same as analysis/sound_model.py's LAST_USED_FILE and _RUN_ID.
LAST_USED_FILE = "last_used"
RUN_ID = re.compile(r"(-?\d+\.\d+)_(-?\d+\.\d+)_(\d{8})_(\d+)m_(\d+)Hz")
# Same as analysis/sound_model.py's DEFAULT_DATE: the day of a preset site
# saved without a date (before sites had their own).
PRESET_DATE = "2022-01-15"
CLEAN_UP_EVERY_S = 3600


# Server time as text, for logs and status files.
def now() -> str:
    return dt.datetime.now().isoformat(timespec="seconds")


def log(msg: str) -> None:
    print(f"{now()}  {msg}", flush=True)


# A JSON file's contents, or None if it is missing or half-written.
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


# Writes <runs>/runner_alive: the backend's proof that the runner is on.
def heartbeat(runs: str, jobs: list[str], args, since: str) -> None:
    write_json(f"{runs}/runner_alive", {
        "pid": os.getpid(), "since": since, "updated": now(),
        "jobs": jobs, "slots": args.parallel,
        # For the Admin page's "days left" (analysis/sound_model.py).
        "keep_days": args.keep_days, "keep_failed_days": args.keep_failed_days,
        # For backends from before 2 runs at once, which read only this.
        "job": jobs[0] if jobs else None,
    })


def mark_failed(run_dir: str, reason: str) -> None:
    """Write "failed" into a run's status.json, keeping what's there."""
    path = f"{run_dir}/status.json"
    status = read_json(path) or {}
    status.update(state="failed", step=None, error=reason, finished=now())
    write_json(path, status)


def fix_interrupted(runs: str) -> None:
    """A run still "running" when the runner starts was cut off by the
    last runner stopping (only one runner runs)."""
    for name in os.listdir(runs):
        status = read_json(f"{runs}/{name}/status.json")
        if status and status.get("state") == "running":
            mark_failed(f"{runs}/{name}", "RuntimeError: The run was cut off (the model runner stopped).")
            log(f"{name}: was cut off, marked failed")


def oldest_job(queue: str, running) -> str | None:
    """The oldest job file that isn't running yet (a running job's file
    stays in the queue until its status.json is in the app folder)."""
    names = [n for n in os.listdir(queue)
             if n.endswith(".json") and n[:-len(".json")] not in running]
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
        touch(f"{app_run}/{LAST_USED_FILE}")
    write_json(f"{app_run}/status.json", status)


def launch(args, job_id: str, cmd: list[str]):
    """Start run_model.py (cmd: its arguments) in its own memory-capped
    scope. Returns the scope's name, the process and its stderr file."""
    # One scope per run, named after the start time and the job id.
    unit = f"soundmodel-{os.getpid()}-{int(time.time())}-{abs(hash(job_id)) % 10**6}"
    full = [
        "systemd-run", "--user", "--scope", "--quiet", f"--unit={unit}",
        "-p", f"MemoryMax={args.memory_max}", "-p", "MemorySwapMax=0",
        MODEL_PYTHON, *cmd,
    ]
    # stderr into a temporary file, not a pipe: a pipe nobody reads while
    # the run goes on would stop the run once it is full.
    stderr = tempfile.TemporaryFile(mode="w+")
    proc = subprocess.Popen(full, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=stderr, text=True)
    return unit, proc, stderr


class Run:
    """One model run in progress."""

    def __init__(self, job_id: str, job_path: str, job: dict, app_run: str, work_run: str,
                 workers: int, unit: str, proc: subprocess.Popen, stderr) -> None:
        self.job_id, self.job_path, self.job = job_id, job_path, job
        self.app_run, self.work_run = app_run, work_run
        self.workers = workers
        self.unit, self.proc, self.stderr = unit, proc, stderr
        self.started = time.time()

    def out_of_memory(self) -> bool:
        """Whether the memory cap stopped the run (its scope ended with
        "oom-kill"). Call once the process has ended."""
        result = subprocess.run(["systemctl", "--user", "show", "-p", "Result", "--value", f"{self.unit}.scope"],
                                capture_output=True, text=True, check=False).stdout.strip()
        # A failed scope stays listed until this.
        subprocess.run(["systemctl", "--user", "reset-failed", f"{self.unit}.scope"],
                       capture_output=True, check=False)
        return result == "oom-kill"

    def stop_scope(self) -> None:
        subprocess.run(["systemctl", "--user", "stop", f"{self.unit}.scope"], check=False)
        self.proc.wait()


def start_job(args, runs: str, work: str, job_file: str) -> Run | None:
    """Start the run for a job file, or remove the file if it can't run."""
    queue = f"{runs}/queue"
    job_id = job_file[:-len(".json")]
    job_path = f"{queue}/{job_file}"
    if not JOB_ID.fullmatch(job_id):
        log(f"{job_file}: bad job name, removed")
        os.remove(job_path)
        return None
    job = read_json(job_path)
    app_run, work_run = f"{runs}/{job_id}", f"{work}/{job_id}"
    if os.path.exists(app_run):
        old = read_json(f"{app_run}/status.json")
        if old and old.get("state") == "failed" and job and job.get("retry"):
            log(f"{job_id}: old failed run moved to {move_aside(runs, app_run)}")
        else:
            log(f"{job_id}: already has a run folder, job removed")
            os.remove(job_path)
            return None
    if os.path.exists(work_run):
        log(f"{job_id}: old work folder moved to {move_aside(work, work_run)}")
    try:
        cmd = model_args(job or {}, work_run, args.workers)
    except (KeyError, TypeError, ValueError) as e:
        log(f"{job_id}: bad job file ({e}), removed")
        os.remove(job_path)
        return None
    log(f"{job_id}: started")
    return Run(job_id, job_path, job, app_run, work_run, args.workers, *launch(args, job_id, cmd))


def retry_with_fewer_workers(args, run: Run) -> bool:
    """If the memory cap stopped the run and it hasn't been tried with
    --retry-workers yet, start it again that way (the app keeps showing
    it as running). True if it was started again."""
    if run.workers <= args.retry_workers or not run.out_of_memory():
        return False
    run.stderr.close()
    seconds = time.time() - run.started
    # run_model.py makes its folder itself: clear the stopped attempt.
    if os.path.exists(run.work_run):
        shutil.rmtree(run.work_run)
    run.workers = args.retry_workers
    run.unit, run.proc, run.stderr = launch(args, run.job_id, model_args(run.job, run.work_run, run.workers))
    run.started = time.time()
    log(f"{run.job_id}: hit the {args.memory_max} memory cap after {seconds:.0f} s, "
        f"started again with {run.workers} workers")
    return True


def check_run(args, run: Run) -> bool:
    """Follow a run: copy its status, stop it at the time limit. True once
    it has ended (and its results are copied)."""
    if run.proc.poll() is None:
        if copy_status(run.work_run, run.app_run) and os.path.exists(run.job_path):
            os.remove(run.job_path)
        if time.time() - run.started <= args.time_limit_min * 60:
            return False
        run.stop_scope()
        end_run(run, f"RuntimeError: The run took longer than {args.time_limit_min:g} min and was stopped.")
        return True
    if retry_with_fewer_workers(args, run):
        return False
    end_run(run, None)
    return True


def end_run(run: Run, reason: str | None) -> None:
    """After run_model.py ended: mark it failed if it didn't say how it
    ended, copy results and status to the app folder, remove the job."""
    run.stderr.seek(0)
    stderr = run.stderr.read().strip()
    run.stderr.close()
    status = read_json(f"{run.work_run}/status.json")
    if not os.path.exists(run.work_run):
        # run_model.py never got as far as making its folder.
        os.makedirs(run.work_run)
        mark_failed(run.work_run, f"RuntimeError: The model did not start. {stderr[-300:]}")
    elif reason or not status or status.get("state") == "running":
        mark_failed(run.work_run, reason or (
            f"RuntimeError: The run stopped without finishing (exit code {run.proc.returncode}; "
            f"it may have run out of memory)."))
    try:
        finish(run.work_run, run.app_run)
    except OSError as e:
        mark_failed(run.work_run, f"RuntimeError: Copying the results for the app failed ({e}).")
        finish(run.work_run, run.app_run)
    if os.path.exists(run.job_path):
        os.remove(run.job_path)
    final = read_json(f"{run.app_run}/status.json") or {}
    log(f"{run.job_id}: {final.get('state')} in {time.time() - run.started:.0f} s"
        + (f" ({final.get('error')})" if final.get("state") == "failed" else ""))


def disk_bytes(folder: str) -> int:
    """Disk space a folder takes (as du counts it)."""
    total = 0
    for root, _, files in os.walk(folder):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_blocks * 512
            except OSError:
                pass
    return total


def write_work_sizes(runs: str, work: str) -> None:
    """<runs>/work_sizes.json: disk space of each full run in the work
    folder, for the Admin page (the backend can't see the work folder)."""
    sizes = {name: disk_bytes(f"{work}/{name}") for name in os.listdir(work)
             if name != "failed" and os.path.isdir(f"{work}/{name}")}
    write_json(f"{runs}/work_sizes.json", sizes)


def do_deletes(runs: str, work: str, active) -> bool:
    """Delete the full run for each <job id>.delete in the queue, then the
    request. A run made again since (its app folder is back) or running
    now is kept. True if any request was handled."""
    queue = f"{runs}/queue"
    handled = False
    for name in os.listdir(queue):
        if not name.endswith(DELETE_SUFFIX):
            continue
        job_id = name[:-len(DELETE_SUFFIX)]
        work_run = f"{work}/{job_id}"
        if not JOB_ID.fullmatch(job_id):
            log(f"{name}: bad name, removed")
        elif job_id in active or os.path.exists(f"{runs}/{job_id}"):
            log(f"{job_id}: made again since the delete, kept")
        elif os.path.isdir(work_run):
            shutil.rmtree(work_run)
            log(f"{job_id}: deleted")
        os.remove(f"{queue}/{name}")
        handled = True
    return handled


# Creates the file if needed and sets its time to now.
def touch(path: str) -> None:
    with open(path, "a"):
        pass
    os.utime(path)


def preset_runs(runs: str) -> set[str] | None:
    """The run id of each preset site's own run (as analysis/sound_model.py's
    preset_run_ids), from the backend's list of {name, lat, lon, src_depth,
    src_freq, date}; None if there is no valid list (then nothing is deleted by
    age). Other runs at a preset site's point are cleaned up as usual."""
    try:
        with open(f"{runs}/presets.json") as f:
            sites = json.load(f)
        return {f"{round(float(p['lat']), 5):.5f}_{round(float(p['lon']), 5):.5f}_"
                f"{str(p.get('date') or PRESET_DATE).replace('-', '')}_"
                f"{int(p['src_depth'])}m_{int(p['src_freq'])}Hz"
                for p in sites}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return None


def clean_up(args, runs: str, work: str, active) -> bool:
    """Delete runs by age (see the module docstring). Waiting, running and
    preset runs are kept. True if any run was deleted."""
    presets = preset_runs(runs)
    if presets is None:
        log("No presets.json yet: clean-up by age skipped")
        return False
    queue = f"{runs}/queue"
    waiting = set(os.listdir(queue))
    deleted = False
    for name in sorted(os.listdir(runs)):
        m = RUN_ID.fullmatch(name)
        if (not m or name in active or f"{name}.json" in waiting
                or f"{name}{DELETE_SUFFIX}" in waiting
                or name in presets):
            continue
        app_run = f"{runs}/{name}"
        status = read_json(f"{app_run}/status.json") or {}
        state = status.get("state")
        if state == "done":
            days, clock = args.keep_days, f"{app_run}/{LAST_USED_FILE}"
            if not os.path.exists(clock):
                touch(clock)
                log(f"{name}: clean-up clock started")
                continue
        elif state == "failed":
            days, clock = args.keep_failed_days, f"{app_run}/status.json"
        else:
            continue
        # Read the time just before deleting, so a run used a moment ago
        # is kept.
        try:
            age_days = (time.time() - os.path.getmtime(clock)) / 86400
        except OSError:
            continue
        if not days or age_days < days:
            continue
        try:
            shutil.rmtree(app_run)
            if os.path.isdir(f"{work}/{name}"):
                shutil.rmtree(f"{work}/{name}")
        except OSError as e:
            log(f"{name}: clean-up delete failed ({e})")
            continue
        log(f"{name}: deleted, {state}, not used for {age_days:.0f} days" if state == "done"
            else f"{name}: deleted, failed {age_days:.0f} days ago")
        deleted = True
    return deleted


def stop_run(run: Run) -> None:
    """Stop a run because the runner is stopping."""
    run.stop_scope()
    os.makedirs(run.work_run, exist_ok=True)
    mark_failed(run.work_run, "RuntimeError: The run was cut off (the model runner stopped).")
    finish(run.work_run, run.app_run)
    if os.path.exists(run.job_path):
        os.remove(run.job_path)
    log(f"{run.job_id}: cut off")


# Turns Ctrl+C / kill into KeyboardInterrupt, so main's clean-up runs.
def stop_on_signal(signum, frame):
    raise KeyboardInterrupt


# Reads the options, then loops forever: start queued jobs, follow running
# ones, delete marked runs, and clean up by age about once an hour.
def main() -> None:
    # Set both by hand: a process started in the background by a script
    # ignores SIGINT, and SIGTERM would otherwise end it without stopping
    # the model run, which lives on in its systemd scope.
    signal.signal(signal.SIGINT, stop_on_signal)
    signal.signal(signal.SIGTERM, stop_on_signal)
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--runs", default=RUNS_DIR, help=f"app folder (default {RUNS_DIR})")
    p.add_argument("--work", default=WORK_DIR, help=f"work folder (default {WORK_DIR})")
    p.add_argument("--parallel", type=int, default=2, help="runs at once (default 2)")
    p.add_argument("--memory-max", default="12G", help="memory cap per run (default 12G)")
    p.add_argument("--workers", type=int, default=12, help="run_model.py workers (default 12)")
    p.add_argument("--retry-workers", type=int, default=6,
                   help="workers for a second try of a run the memory cap stopped (default 6)")
    p.add_argument("--time-limit-min", type=float, default=30, help="stop a run after this long (default 30)")
    p.add_argument("--keep-days", type=float, default=90,
                   help="delete runs not used for this long (default 90; 0 = never)")
    p.add_argument("--keep-failed-days", type=float, default=7,
                   help="delete failed runs this long after they failed (default 7; 0 = never)")
    args = p.parse_args()

    runs, work = os.path.abspath(args.runs), os.path.abspath(args.work)
    queue = f"{runs}/queue"
    for folder in (queue, work):
        if not os.path.isdir(folder):
            sys.exit(f"{folder} does not exist. Make it first (see pipeline/README.md).")
    since = now()
    fix_interrupted(runs)
    active: dict[str, Run] = {}
    do_deletes(runs, work, active)
    clean_up(args, runs, work, active)
    last_clean_up = time.time()
    write_work_sizes(runs, work)
    log(f"Waiting for jobs in {queue} (up to {args.parallel} at once, {args.memory_max} each); "
        f"runs kept {args.keep_days:g} days after last use, failed ones {args.keep_failed_days:g} days")
    try:
        while True:
            sizes_changed = False
            for job_id, run in list(active.items()):
                if check_run(args, run):
                    del active[job_id]
                    sizes_changed = True
            # Before starting jobs, so a run deleted and then asked for
            # again starts from an empty work folder.
            if do_deletes(runs, work, active):
                sizes_changed = True
            if time.time() - last_clean_up >= CLEAN_UP_EVERY_S:
                last_clean_up = time.time()
                if clean_up(args, runs, work, active):
                    sizes_changed = True
            if sizes_changed:
                write_work_sizes(runs, work)
            while len(active) < args.parallel:
                job_file = oldest_job(queue, active)
                if not job_file:
                    break
                run = start_job(args, runs, work, job_file)
                if run:
                    active[run.job_id] = run
            heartbeat(runs, list(active), args, since)
            time.sleep(POLL_S)
    except KeyboardInterrupt:
        for run in active.values():
            stop_run(run)
        raise


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        log("Stopped")
