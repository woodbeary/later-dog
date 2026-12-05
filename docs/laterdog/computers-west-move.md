# Moving Jacob's computers to US West without downtime

Written December 5, 2026. Nothing here has run on his account.

Sources:

- `cf containers applications instances list`, read at 23:50 UTC on December 4;
- the box inventory `GET /api/laterdog/box/moves` and `GET /api/laterdog/box-screens`;
- his home's own log, read with GET only.

## Where his pieces are

| Piece | Where | Needs a move? |
|---|---|---|
| Home container | `dfw01`, Dallas (WNAM), since December 4 23:07 | No: WNAM is the finest container limit. |
| Home Durable Object | LAX | No |
| Coordinator objects (each dog's queue, each chat's messages) | US | No |
| 35 running dog computers | `sea10`, `pdx02`, `lax08`, `lax13`, `sjc11` | No |
| Personal box `box:registry` (86 dogs' screens and work) | `dfw05`, Dallas | No; see "A coast box" below. |
| Pool host (warm engines) | `lax10` | No |
| heloc's own computer `cmp_hem5ih4kjweo` | `sin15`, Singapore | Yes |
| dog "new" own computer `cmp_qxht3vximrxa` | asleep; Cloudflare has no instance on record | Yes, with heloc |
| Drawer's old computer `cmp_k3gt2yxk25k5` | asleep | No: Drawer already runs on the box. |
| Task computer `cmp_ozu5zkoju72w` | `dfw13`, stuck since November 28 | Retire it; no move needed. |

The coordinator calls are the evidence that his coordinator objects are in the US. Median wall time of the home Worker's
calls to `/api/internal/coordinator/*`:

| Home container in | inbox | admission | history |
|---|---|---|---|
| Chennai (December 4, 22:25–22:30) | 278 ms | 274 ms | 704 ms |
| Dallas (December 4, 23:40–23:58) | 12 ms | 9 ms | 50 ms |

Out of the 100 computer instances Cloudflare lists, stopped ones included, only heloc's is outside WNAM.

## Folder opens before and after the home moved

| Computer | Home in Chennai | Home in Dallas, after the restart storm |
|---|---|---|
| Box `cmp_box4726…` | 7.0 s median (n=6); files 4.5 s | 2.0 s; files 1.4 s |
| Box `cmp_boxbd4d…` | 6.0 s median (n=5); files 3.6 s | 1.2 s; files 0.7 s |
| heloc, Singapore | 3.0 s median (n=10); files 1.15 s | 3.5 s; files 2.1 s |

- The `access` step fell from about 1.5 s to 0.4–0.5 s everywhere.
- heloc's first open after the restart took 37.6 s (files 33.1 s). It came in the storm at 23:10–23:11, when 75 folder
  calls failed. None has failed since.
- These are single samples after the move. Read more from `/api/home-log` before and after the computers move; do not
  create load to measure.

## How a computer moves: a new West object, with state carried over

A computer runs beside its Durable Object, and an object never moves. later.dog already has the move for a dog's own
computer, the box move, which 15 of his 18 dog computers have been through:

1. `POST /api/laterdog/box/moves/<dog>/from/<computer>` wakes the old computer and packs the dog's `/home/dog`.
   - It stores the package in R2 `laterdog-box-state`, which is in WNAM.
   - It checks the stored copy's sha256 and its file, byte and link counts against the computer's, and removes the copy
     if they differ.
   - The old computer is not changed.
2. The personal box restores the package when that dog starts on it.
3. `PUT /api/laterdog/box-screens/<dog>` with `{ "box": true, "work": true }` switches the dog's browser, commands and
   engine to the box from its next turn. `{ "box": false }` switches it back. The old computer stays asleep with its
   own snapshot, and the daily retire job deletes it only after 14 days untouched.

The box is the prepared West instance: it is already running in WNAM before anything switches. The script refuses to go
on unless it is.

### Proved on the West test home

December 4, 2026, fixture pool `laterdog-claude-west-pool`, test dog `cb38c3f8`:

- New computer `cmp_dndozh5l5qmd` in `lax05`. A marker file and a 2,000-line file were written to it.
- `POST /v1/box/moves/<dog>/from/cmp_dndozh5l5qmd`: ok in 16 s, 20 files, sha256 `ad1e08c9…`, counts checked.
- 15 s later, the box answered `run` with the marker and the 2,000 lines.
- The box is a new object made with the West hint; it started in `lax05`. The old computer was still running and
  unchanged.
- Not proved there: the `box-screens` switch. The test home's server build predates that route. Jacob's home serves
  it; `GET` answered with 86 dogs.

## Jacob's commands

Each one stops unless his home is idle (`/Volumes/fable-work/D4/WEST/idle-check.mjs`):

- no message or typing from him for 20 minutes, from Workers observability;
- no turn running, from his home through later.dog Dev at `127.0.0.1:8999`;
- his home's last save less than 5 minutes old.

`--check` runs only the reads.

```bash
zsh /Volumes/fable-work/D4/WEST/move-computers.sh --check
```

```bash
zsh /Volumes/fable-work/D4/WEST/move-computers.sh
```

It moves heloc, then "new", one at a time. Before each switch it checks the idle state again and checks that the dog's
files answer on the box. It prints the way back for each dog and logs to `/Volumes/fable-work/D4/WEST/evidence/`.

## A coast box

The box is in Dallas because it was made without a hint. Dallas is about 30 ms farther from Los Angeles than the coast,
and the home container is in Dallas too. A box on the coast means new box objects (shards are separate objects) and
moving 86 dogs' saved state onto them. That is its own change, not part of this move.
