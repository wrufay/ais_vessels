# Concerns

Known limits and risks that could be improved later.

## No database backups

The `ais` database (about 30 GB) has no backup. If the disk or the
`pgdata` folder is lost, the CCG data can only be reloaded while CCG still
has the source files, and feedback and usage counts are gone.

Possible fixes:
- A nightly `pg_dump -Fc` (or a weekly one plus TimescaleDB's own
  per-chunk dumps) written to another drive.
- At least back up the small tables (`feedback`, `usage_events`,
  `site_texts`, `vessels`, `ingestion_log`).

## Database port open with the default password

`docker-compose.yml` publishes port 5432 on all network interfaces, with
user and password `postgres` / `postgres`. Anyone on the DFO network who
finds the port can read and change the data.

Possible fixes:
- Publish it on `127.0.0.1:5432` only. The preview backend and the cron
  script reach it through the host, so check both still connect.
- Set a real password (then update `DATABASE_URL` in both compose files
  and the scripts' default).

## The sound model runner is not a service

It runs in a tmux session and has to be started by hand after every
reboot. Until then, new noise impact settings can't be run.

Possible fix: a systemd user service (with lingering on), or a system
service that runs as a normal user.

## Only 2 sound model runs at a time

The model runner (`pipeline/sound_model_runner.py`) does at most 2 runs at
once, so a third user waits in line. This keeps the server from running out
of memory.

Possible fixes:
- Run common sites in advance (preset sites already do this).
- Offer a finished run that is close enough (e.g. within 1 km, same date,
  depth and frequency; limits to be agreed with the scientists).
- Allow more runs at once (`--parallel 3`) after checking the memory.

## Model results are stored twice, and not on /tank

Each run is saved on `/tank` (full run) and again in
`/home/shared/soundModelRuns` (results only, the copy the website reads),
about 150–350 MB each. Snap Docker can't see `/tank`, so the website can
only read from `/home`, which has much less space. Runs nobody has used for
90 days are deleted.

Possible fixes:
- Delete the results on `/tank` after copying them.
- Make `/home/shared/soundModelRuns` a ZFS folder that stores on `/tank`
  (needs sudo and a test).
- Switch to normal Docker, which can see `/tank` (big change).

## Ocean data for the sound model covers January 2022 only

Users can only pick days in January 2022. Other seasons need more ocean
data files (about 3.65 GB per day) from the model's owner.

## The database grows about 5 GB a month

From the CCG feed (about 2 GB a month on disk after ZFS compression).
There is no compression in TimescaleDB and no rule to drop old data.
Region queries over long periods also get slower as months add up.

Possible fixes: TimescaleDB compression for months older than a few
months, or moving the db to a bigger drive (planned, see HANDOFF.md).
