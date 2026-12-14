# Handoff

State of the project on **2026-12-10**, when the current developer's term
ended. Read this first, then [DEPLOYMENT.md](DEPLOYMENT.md).

## Who to ask

Ask the team for current names and contacts.

| Role | For |
|---|---|
| Noise impact package owner | the `ns_pile_driving_noise_mapping` package and its threshold workbook |
| Sound model owner | the sound propagation model (`/tank/projects/csrf/soundpropagation_app`), more ocean data, and the CCG decode feed |
| Supervisor and IT | the server, its drives, user accounts and groups |

## What is deployed

| Site | Commit | Notes |
|---|---|---|
| Preview (:8888) | `6655bbe` (= `main`) | built 2026-12-10 |
| Live (:80) | `8966b62` | built 2026-12-09; 4 commits behind `main` |

`main` has these on top of live, all checked on preview: model runs not
used for 90 days are deleted (with "last used" on the Admin page), the
Preset sites section on the Admin page, 12 GB per model run with a retry
on fewer workers, and preset sites' runs kept until the site is deleted.
To deploy, see DEPLOYMENT.md → "Deploy a change".

## Must do before the current developer's account is removed

Some things run under that personal account and stop when it goes.

1. **CCG data load.** It runs as a cron job under that account. Set up
   the same job under the new owner's account, then remove the old one.
2. **Sound model runner.** It runs in that account's tmux session
   `soundmodel`, from that account's own clone. First deploy `main` to
   live (so the live folder has the newest runner code), then stop the old
   runner and start it as the new owner from the live folder (command in
   DEPLOYMENT.md → "Start the sound model runner").
3. **Folder owner.** `/home/shared/soundModelRuns` belongs to that account
   and its personal group, so nobody else can write there. Before step 2,
   run (as that account, or with sudo):
   ```bash
   chgrp -R vessel-dev /home/shared/soundModelRuns
   chmod -R g+rwX /home/shared/soundModelRuns
   find /home/shared/soundModelRuns -type d -exec chmod g+s {} +
   ```
   `/tank/projects/csrf/soundpropagation_app/app_runs` is group-writable
   for group `sharedgroup`: the new owner must be in that group.
4. **Test backend container.** `vessel-tracks-test-backend` (:8005) runs
   that account's clone. Remove it:
   `sg docker -c "docker rm -f vessel-tracks-test-backend"`.
5. **GitHub.** The repo is on the original developer's personal account
   (see `git remote -v`) and is **public**. Decide who can push to it, or
   move it to a team account (private, if possible).
6. **Admin password.** In `/home/shared/vessel-tracks/.env`
   (`FEEDBACK_INBOX_PASSWORD`); readable by group `vessel-dev`. Change it
   if needed (then rebuild the backend).

## Open items

- **CCG feed stopped around 2026-12-06.** The source file
  `Dynamic_CCG_AIS_UTC_Log_2026-12-01.nc` is half-written and nothing newer
  exists. Ask the sound model owner about the decoder. The cron job loads
  the data on its own once files appear.
- **No database backups.** Needs a plan (e.g. nightly `pg_dump` to another
  drive). See CONCERN.md.
- **Database to a spinning drive.** The supervisor and IT are to confirm
  which drive (an old NAS disk may hold data). Same steps as the
  2026-12-09 move (stop db, copy `pgdata`, set a new `PGDATA_PATH` in the
  live `.env`, `docker compose up -d --no-deps db`). Expect slower first
  queries (estimate: ~10 s instead of ~1 s for a one-week region query
  when not cached); use ZFS with lz4 compression.
- **Old copies to delete** after a few weeks of the new db setup working
  (about 20 GB): the old `pgdata` in the original developer's home folder
  and `/home/shared/pgdata-stale-2026-08-21`. Tell the original developer
  the db has moved and not to run `docker compose` in that old folder.
- **Leftovers that can be deleted:** old test runs in
  `/tank/projects/csrf/soundpropagation_app/runs` (2.1 GB), 10 unused
  docker volumes (`docker volume ls -f dangling=true`), unused frontend
  files `components/BottomBar.tsx` and `components/RightPanel.tsx`, and
  the unused helpers marked "Not used" in `utils/mapStyles.ts`.
- **Sound model limits** (see CONCERN.md): 2 runs at once; ocean data
  only for January 2022. More dates need more ocean data from the sound
  model owner.

## Ideas not started

- Noise impact: offer a finished run that is close enough (needs limits
  agreed with the scientists), a note on the intended use and limits of
  the results, noise level at a clicked point.
- Depth: depth profile along the measure line, mooring depth check.
- Run the sound model runner as a system service, so it starts after a
  reboot on its own.

## History

Why things are the way they are is in the git log (`git log --oneline`,
about 390 commits).
