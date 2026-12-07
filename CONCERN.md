# Concerns

Known limits that could be improved later.

## Only 2 sound model runs at a time

The model runner (`pipeline/sound_model_runner.py`) does at most 2 runs at
once, so a third user waits in line. This keeps the server from running out
of memory.

Possible fixes:
- Run common sites in advance.
- Offer a finished run that is close enough (e.g. within 1 km, same date,
  depth and frequency; limits to be agreed with the scientists).
- Allow more runs at once (`--parallel 3`) after checking the memory.

## Model results are stored twice, and not on /tank

Each run is saved on `/tank` (full run) and again in
`/home/shared/soundModelRuns` (results only, the copy the website reads),
about 150–350 MB each. Snap Docker can't see `/tank`, so the website can
only read from `/home`, which has much less space. Nothing is ever deleted.

Possible fixes:
- Delete the results on `/tank` after copying them.
- Make `/home/shared/soundModelRuns` a ZFS folder that stores on `/tank`
  (needs sudo and a test).
- Switch to normal Docker, which can see `/tank` (big change).
- Delete runs nobody has used for a while.
