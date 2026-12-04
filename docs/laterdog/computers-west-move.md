# Moving Jacob's computers to US West without downtime (plan, not run)

Written December 4, 2026, after his home moved to `sjc11`. Nothing here has been run. Where the steps come from:

- `cf containers applications instances list`, read at 22:34 UTC;
- his home's own log, read with GET only;
- the code on `claude/deploy-guard`.

## Where his computers are

| Piece | Where | Needs a move? |
|---|---|---|
| heloc's own computer `cmp_hem5ih4kjweo` | `sin15`, Singapore | Yes. It is the only far computer. |
| Eight dog computers (`cmp_6nb445jauf7r` …) | `pdx02`, `sjc11`, `lax08` | No |
| Personal box `box:registry` (86 dogs' screens and work) | `dfw05`, Dallas (WNAM) | No. Dallas is about 30 ms farther from Los Angeles than the coast, and an object cannot move. |
| Pool host (warm engines) | `lax10` | No |
| Task computer `cmp_ozu5zkoju72w` | `dfw13`, stuck since November 28 | Separate fault: it should be retired, not moved. |

A computer runs where its Durable Object runs, and a Durable Object never moves. Moving heloc's computer means moving
heloc onto a computer that is already in the West. The personal box is that computer, and later.dog already has the
path: the box move copies a dog's own computer into the box and leaves the old one as it was.

## Why heloc's computer matters more now

Folder opens for heloc, from his home's log (`folder service: Work folder … opened on …`):

| When | Home | Computer | Median open | Steps |
|---|---|---|---|---|
| Dec 3–4, 11 opens before 23:00 | Chennai | Singapore | 3.0 s (2.8–3.3) | access 1.4–1.8 s, files 1.1–1.6 s |
| Dec 4 23:11, first open after the move | San Jose | Singapore | 37.6 s | files 33.1 s, right after a restart |
| Dec 4, box dogs, for comparison | Chennai | Dallas box | 6–7 s | files 3.3–10.1 s |

Chennai to Singapore was a short trip; San Jose to Singapore is not. Before anything moves, measure ten warm heloc opens
from the new home, so the before and after numbers compare the same home. Read them from `/api/home-log` with GET only.

## When it may run

All of these must hold:

1. `node scripts/live-deploy.mjs computers --check-only` passes. That means:
   - nobody has written in 20 minutes;
   - no turn is running in any home;
   - its output is kept with the evidence.
2. Jacob says he is away, or it is between 1 and 6 AM in Los Angeles and he has not written since midnight.
3. heloc has no running cloud task. Check `GET /api/laterdog/jobs?bot=13e1e9d2-9beb-40c5-af8d-85a92061614b` and the
   pool.
4. His home's latest `manifest.json` in R2 is less than 5 minutes old. Check with
   `cf r2 objects list --bucket-name laterdog-homes --prefix homes/85017f22…/manifest.json`.

If any check fails partway, stop. Nothing has switched until step 4, so stopping is safe at any point before it.

## Steps

### 1. Make the West side ready before anything switches

- Wake the box with a no-op: `POST /v1/box/desktops/<a box dog>/run` with `true`. This goes through the computers API
  and starts the box if it sleeps.
- Wait for its placement line `laterdog placement: box … colo=DFW` in `laterdog-computers` observability. This line
  exists only once the computers Worker with the placement code is live; see "Before the move".
- Read `GET /api/laterdog/box/moves`. It should list `cmp_hem5ih4kjweo` with its `snapshotAt` and no stored package.

### 2. Copy while the old computer keeps serving

Send `POST /api/laterdog/box/moves/13e1e9d2-9beb-40c5-af8d-85a92061614b/from/cmp_hem5ih4kjweo` through the home's
owner route; it allows 20 minutes.

- It packs heloc's `/home/dog` on the Singapore computer and stores the package in `laterdog-box-state`, which is in
  WNAM.
- It records the package's size and sha256.
- heloc keeps running on `cmp_hem5ih4kjweo` the whole time; nothing points at the box yet.

### 3. Check the new place answers before switching

- `GET /api/laterdog/box/moves`: the package for `cmp_hem5ih4kjweo` must be listed with the same bytes and sha256 as
  the move answer.
- On the box, run a no-op for heloc and read one known file.

If either fails, stop here. Nothing has switched.

### 4. Switch, with the old computer kept as the way back

Send `PUT /api/laterdog/box-screens/13e1e9d2-9beb-40c5-af8d-85a92061614b` with `{ "box": true, "work": true }`.

- From the next turn on, heloc's browser, commands and engine run on the box.
- The way back is the same call with `{ "box": false }`. heloc then goes back to `cmp_hem5ih4kjweo`, which wakes from
  its own snapshot.
- The old computer is not touched. The daily retire job deletes a moved computer only after 14 days asleep and
  untouched. Add heloc to `RETIRE_KEEP_DOGS` if the trial should last longer.

### 5. Measure

- Ten warm heloc folder opens, compared with the ten measured before.
- heloc's "first words" in `reply timing` lines.
- `/api/health` time to first byte from Los Angeles.

## Before the move: the other West pieces

These ship the placement code to the other Workers. Each restarts something, so each waits for the same window and
goes through `scripts/live-deploy.mjs` or its own check.

| Deploy | What restarts | How |
|---|---|---|
| `laterdog-home` Worker with `HomesApi.activity` | Durable Objects only | `node scripts/live-deploy.mjs home --containers-rollout=none`, then check `--check-only` reads every home. |
| `laterdog-computers` with location hints | Durable Objects; computers' containers keep running | `node scripts/live-deploy.mjs computers --containers-rollout=none`. New computers and boxes are then created in the West. |
| `laterdog-coordinator` with location hints | Its Durable Objects; it has no containers | `wrangler deploy --config wrangler.coordinator.jsonc` in the same quiet window. |
| `laterdog-supervisor` with the WNAM region | The supervisor container. It is not a person's home, but cloud jobs pause. | When no cloud job runs. It is already in `sjc07`. |
| Supervisor state bucket `laterdog-state` (ENAM) | The supervisor | Create `laterdog-state-west` in WNAM, copy its 16 objects (3.3 MB), switch the binding, deploy with the supervisor. Keep the old bucket for a week. |

## What this plan cannot promise

- A Durable Object-bound computer has no prepared instances. The box is the prepared West computer for heloc, but a
  box restart is still a cold start.
- Cloudflare's `wnam` includes Dallas and Denver. The box stays in Dallas.
- The way back depends on `cmp_hem5ih4kjweo`'s snapshot. It was taken at generation 2 (December 4, 22:16). Snapshots
  live 30 days (`SNAPSHOT_LIFE_DAYS`).
