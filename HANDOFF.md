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

## Open items

- **Sound model limits** (see CONCERN.md): 2 runs at once; ocean data
  only for January 2022. More dates need more ocean data from the sound
  model owner.

## History

Why things are the way they are is in the git log (`git log --oneline`,
about 390 commits).
