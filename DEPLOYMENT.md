# Deployment and operations

How the site runs on the server, how to deploy a change, and
what to check when something breaks. All docker commands need the `docker`
group; if your login session is older than your group membership, wrap them:
`sg docker -c "..."`.

## What runs where

| Thing | Where | Notes |
|---|---|---|
| Live site | `/home/shared/vessel-tracks` | git checkout on a fixed commit (detached HEAD). Compose project `vessel-tracks`: `db`, `backend` (:8000), `frontend` (:80 and :8080) |
| Preview site | `/home/shared/vessel-tracks-preview` | git checkout on branch `main`. `docker-compose.preview.yml`, project `vessel-tracks-preview`: `backend`, `frontend` (:8888). No db of its own: it uses the live db |
| Database files | `/home/shared/vessel-tracks/pgdata` | set by `PGDATA_PATH` in the live folder's `.env`. Gitignored |
| Passwords | `.env` in each folder | `FEEDBACK_INBOX_PASSWORD` (Admin page). Never commit |
| CCG data load | a cron job | runs `pipeline/ingest_ccg_streaming.py` regularly |
| Sound model runner | tmux session `soundmodel` | `pipeline/sound_model_runner.py`, log in `/home/shared/soundModelRuns/runner.log`. Not a service: start it by hand after a reboot |
| Noise impact package | `noise_impact_code/` in each site folder | gitignored clone of `/home/shared/git/noise_impact_code.git`. Each site has its own copy |

Shared folders the backend mounts (see `docker-compose.yml`; all must exist
before the backend starts):

| Folder | Used for |
|---|---|
| `<live folder>/pipeline/noise_data` | noise model GeoTIFFs (Layers panel). Most are not in git |
| `<live folder>/pipeline/bathy_tiles` | seabed basemap tiles, zoom 11-12 (434 MB, not in git) |
| `/home/shared/bathymetry` | seabed depth files (cursor depth readout) |
| `/home/shared/soundModelRuns` | sound model jobs and results (read-write) |
| `/home/shared/natural_earth` | coastlines for the noise impact map picture |
| `/home/shared/WEA_shapefiles` | wind energy area outlines for the map picture |

The sound model itself lives in `/tank/projects/csrf/soundpropagation_app`
(`codes/run_model.py`); full runs go to its `app_runs/`. Snap Docker can't
see `/tank`, which is why the runner runs on the host, not in Docker.

Write access: `/home/shared/vessel-tracks*` belong to group `vessel-dev`.

## Deploy a change

1. Commit and push from your own clone (`git push origin main`).
2. Preview:
   ```bash
   cd /home/shared/vessel-tracks-preview
   git pull
   sg docker -c "docker compose -f docker-compose.preview.yml up -d --build"
   ```
3. Check it on port 8888 (click through the changed feature).
4. Live (it is on a detached commit, so `git pull` does not work):
   ```bash
   cd /home/shared/vessel-tracks
   git fetch origin
   git checkout <commit>
   sg docker -c "docker compose up -d --build --no-deps frontend backend"
   ```
   `--no-deps` matters: it leaves the db container alone.
5. Extra steps, only when needed:
   - Noise impact package changed: `git -C noise_impact_code fetch` and
     `git -C noise_impact_code checkout <commit>` in that site folder, then
     rebuild the backend.
   - `pipeline/sound_model_runner.py` changed: restart the runner (below).
     A restart stops any run in progress (it is marked failed and can be
     run again).
   - A new `analysis/*.py` file: it needs a `COPY` line in
     `docker/backend.Dockerfile`, or the backend fails to start (nginx then
     shows "Could not reach the server").

Roll back = `git checkout <old commit>` in the live folder and the same
compose command.

To see what is deployed: `git -C /home/shared/vessel-tracks log -1 --oneline`
(the containers are built from that, if nobody forgot to rebuild).

## Things never to do

- **Never run `docker compose` in the old copy of the project** in the
  original developer's home folder. Both folders are named
  `vessel-tracks`, so it would replace the live containers and switch the
  db back to the old copy.
- **Never run `git clean -x`, `git clean -X`, `git reset --hard`,
  `git checkout -- .` or `git stash` in the live folder.** `pgdata` is
  gitignored (clean would delete the database) and the regenerated noise
  GeoTIFFs are local changes (the others would overwrite them).
- Don't name another clone `vessel-tracks` and run compose in it, for the
  same reason as the first point.
- Don't run `docker compose up` without `--no-deps frontend backend` in the
  live folder unless you mean to recreate the db container.

## Start the sound model runner

After a reboot, or after changing its code:

```bash
tmux kill-session -t soundmodel   # only if one is running
tmux new -d -s soundmodel 'cd /home/shared/vessel-tracks && python3 pipeline/sound_model_runner.py 2>&1 | tee -a /home/shared/soundModelRuns/runner.log'
```

It needs: write access to `/home/shared/soundModelRuns` and to
`/tank/projects/csrf/soundpropagation_app/app_runs`, and a working
`systemd-run --user` (it caps each run's memory with it). Options are in
the script's docstring. While it is off, the site still shows runs that
exist and says "Model runner is off" for new ones.

## Health checks

```bash
sg docker -c "docker ps"                                   # the 3 live and 2 preview containers are "Up"
curl -s http://localhost:8000/                             # {"message":"app is running"}
curl -s http://localhost:8000/api/ccg/status               # time of the newest CCG position
cat /home/shared/soundModelRuns/runner_alive               # "updated" within the last 30 s
tmux attach -t soundmodel                                  # runner output (detach: Ctrl+b, then d)
```

Open the database:

```bash
sg docker -c "docker exec -it vessel-tracks-db-1 psql -U postgres -d ais"
```

Backend errors: `sg docker -c "docker logs --tail 100 vessel-tracks-backend-1"`.
