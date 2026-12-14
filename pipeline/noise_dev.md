# Noise model GeoTIFFs: how to make them and add a variable

The Layers panel shows monthly ocean noise maps for three variables:
`combined_noise`, `vessel_noise` (19 depths x 5 frequencies each) and
`wind_noise` (5 frequencies, no depth). All are done (October 2026). This
file is for redoing them or adding another variable.

## 1. Make the GeoTIFFs

Source: daily NetCDFs at `/mnt/shared_remote/<YYYYMM>/<YYYYMMDD>.nc`
(sshfs mount, Feb 2020 - Apr 2021).

`run_<variable>_all_combos.sh` runs `noise_to_geotiff.py --monthly` for
every frequency/depth combo. It skips combos already done and stops on the
first real error. For a new variable, copy one and change `--variable`.

One combo takes about 2 hours, so a full set of 95 takes about 8 days.
Run it in tmux so it survives a dropped connection:

```bash
tmux new -s noise-convert
cd /home/shared/vessel-tracks
pipeline/run_vessel_noise_all_combos.sh
# detach: Ctrl+b, then d.   Come back: tmux attach -t noise-convert
```

Output goes to `pipeline/noise_data/<variable>_f<freq>_d<depth>/YYYY-MM.tif`
in that folder, which is the folder the live backend reads.

`wind_noise` has no depth in its NetCDF, so it has only 5 combos and
`--depth` is ignored (files go in `_d10` folders).

## 2. Check it is complete

```bash
curl http://localhost:8000/api/noise/available
```

Expect 19 depths x 5 frequencies for a variable with depth, 5 entries for
one without.

## 3. Code changes for a new variable

- `analysis/noise.py`: add it to `NOISE_VARIABLES`. If its values make
  the auto colour scale useless, add an entry in `AUTO_SCALE_FLOOR_DB`
  (vessel noise has one: some cells go down to about -118 dB).
- `frontend/src/components/LayersPanel.tsx`: add the `<option>` to the
  variable list.
- `frontend/src/useNoiseLayer.ts`: a variable without depth goes in
  `NO_DEPTH_VARIABLES` (the Depth row is hidden).
- Usage counts: add a `noise_<name>` event (see DEVELOPMENT.md) and map
  the variable to it in `useNoiseLayer.ts`.

Known issue in the source data: some timesteps (found in 2020-02-23) put
a whole block at 154-178 dB; `MAX_PLAUSIBLE_DB` (145 dB) in
`noise_to_geotiff.py` drops such values.
