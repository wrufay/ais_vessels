# Concerns

Known limits of the app that could be improved later: what the problem is,
why it is like this, and the options. Written 2026-12-07.

## Noise impact: only 2 sound model runs at a time

**Problem.** Each new pile location, date, source depth or frequency needs
a run of the sound propagation model. The model runner
(`pipeline/sound_model_runner.py`) does at most 2 runs at once. A third
user who presses Run with new settings waits in line ("Model run waiting
for 1 other run") until one of the 2 runs ends. Up to 10 runs can wait;
more are refused ("Too many model runs are waiting").

**Why.** A run uses 12 CPU cores and peaks at about 3.4 GB of memory
(each run is capped at 6 GB). The server has 72 cores and 62 GB, shared
with the database, desktop sessions and other people's work. `free`
shows only about 11–19 GB "available", but about 21 GB of the "used"
memory is the ZFS disk cache (`/proc/spl/kstat/zfs/arcstats`), which
shrinks when programs need memory. So there is likely room for more than
2 runs; 2 was chosen to be safe, since running out of memory would hurt
everything on the server.

**How much it matters now.** Most runs take 20–60 s (deep water at low
frequency can take about 4 min), and a finished run is kept, so the same
settings later show results at once. With few users, waits are rare and
short.

**Options.**
- Run the common sites in advance, so most users never start a run.
- Reuse a nearby finished run: when a finished run is close to the
  user's settings (e.g. within 1 km, same date, depth and frequency),
  offer it instead of a new run. What counts as "close enough" for date,
  depth and frequency is a science question and needs to be agreed with
  the modellers first.
- Allow more runs at once: start the runner with `--parallel 3` (or
  more), after watching the server's memory while several runs go (each
  run's cap is `--memory-max`, so the most it can take is parallel × cap).
  Or run the model on a bigger machine.

## Noise impact: model results are stored twice, and not on /tank

**Problem.** Every model run is saved in two places, and neither copy is
ever deleted:
- `/tank/projects/csrf/soundpropagation_app/app_runs/<run>`: the full run
  (results, the seafloor and ocean data cut out for the point, pictures,
  log), about 150–350 MB.
- `/home/shared/soundModelRuns/<run>`: a copy of the results only
  (`csnapOut`), about 150–350 MB. This is the copy the website reads.

`/home` has about 224 GB free and is shared with everything on the
server; `/tank` has about 18 TB. So the results the app needs sit on the
small disk, and the results are stored twice.

**Why.** Docker on this server is the "snap" version, which runs in a
sandbox: its containers can only see folders under `/home` (and not
hidden dot-files there). They can't see `/tank` at all (a `/tank` mount
shows up empty). The website's backend runs in Docker, so it can only
read results under `/home/shared`. Moving Docker's own files to `/tank`
would not help: the sandbox stays the same.

**Options**, smallest first:
- Stop the double copy: after copying the results to `/home/shared`, the
  runner deletes them on `/tank` and keeps only the log, input data and
  pictures there (about 55 MB per run). Needs no admin rights.
- Make `/home/shared/soundModelRuns` a ZFS dataset from the `/tank` pool,
  mounted at that path: Docker sees a normal folder under `/home`, but
  the bytes sit on `/tank`. Needs sudo, and needs a test first to check
  that snap Docker can see it.
- Replace snap Docker with the normal Docker package, which can mount
  `/tank` directly. This is a big change: needs sudo (and maybe IT), and
  every container on this Docker (live site, database, preview, test
  backend, and other apps) has to be moved, with the live site down for
  a while.
- Either way, add a clean-up rule (e.g. delete runs nobody has used for
  a set time). A deleted run is safe: the app runs the model again when
  someone needs it.
