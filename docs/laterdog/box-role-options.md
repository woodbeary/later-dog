# What the personal box is for: options

The owner chose **B** on 2026-12-01; see [Decision: B](#decision-b) at the end. The rest of this page is the comparison as it
was written before the choice. Numbers come from the computers README
([deploy/laterdog/computers](../../deploy/laterdog/computers/README.md)) and
[handoff-2026-11-30.md](handoff-2026-11-30.md); a figure measured on stand-in dogs is labelled as such.

## How it works today

- **What it is.** A `PersonalBox` Durable Object with one `standard-4` container (4 vCPU, 12 GiB) per person
  (`computers/src/box.ts:8`). Each dog gets its own uid, mount namespace and network namespace, with `/proc` hidden and
  nftables between dogs (computers README:271-319). A dog has no root on the box.
- **What runs there.** Once a dog is listed in the home's box file (`server/laterdog/box-screen.ts:43`), its desktop,
  its commands, its heavy `run_on_computer` jobs (`server/computers.ts:543-547`) and its engine, when the engine runs on
  a computer (`:627`), all go to the box. The pool still takes Claude engines first when the pool is on for that dog
  (`server/laterdog/pool-opener.ts:515-536`); the box is the "dog's computer" behind it.
- **Who gets it.** Only Cloud plans, never the trial (`box-routes.ts:13`). On a home where any dog is on the box, every
  new dog starts there too (`server/laterdog/box-default.ts:22-24`). The owner's home has all dogs on the box
  (handoff:39).
- **Size and sharding.** Up to `BOX_DOGS_PER_BOX` dogs per box (30 in `wrangler.jsonc:71`), then a second box; a dog
  unused for 14 days frees its place (`box-routes.ts:26-44`). At most 6 desktops open at once per box (`box-routes.ts:9`).
- **Staying up.** The container stops after 5 idle hours (`box.ts:14`). Profiles go to R2 `laterdog-box-state` every
  10 minutes for dogs with an open desktop, on desktop close, and before a planned restart (`box.ts:404-411`, `:264`,
  `:118`). Jobs on the box are not durable (`durableJobs: false`, `server/computers.ts:590`).
- **Leaving it.** `box-migrate.ts` moves a per-dog computer's home onto the box; the 14-day retire of old per-dog
  computers runs from a launch agent on the owner's Mac (handoff:20).

Recorded speed: 20 stand-in dogs on one `standard-4` box, first reply 5.9 s steady and about 44 s right after a box
restart (handoff:22); later replies 2.1 s (README:316-319). A per-dog computer wakes from its snapshot in 5.6 to 5.8 s
and first boots in 6.6 s, sometimes 18.6 s (README:39-42). A pool host starts in 12.2 s; a new pool engine opens in
120 to 180 ms and a warm one in 84 ms (README:258-262). Prices: `standard-4` about $0.113 an hour idle and $0.40 flat
out; `standard-2` about $0.057 and $0.13 (README:759-762). The plan is $10 a month for 40 hours (`wrangler.jsonc:94-95`).

## Options

### A. The box is where every dog of a Cloud home runs

What today's owner home does, made the rule for all Cloud homes.

- **Code.** Turn `box-default.ts` from "if one dog is on the box" into the plan's default; per-dog computers stay for
  trials and own-account deploys. Save every dog with changes, not only those with a desktop. Make box jobs durable or
  say they are not.
- **Cost.** One box awake all day costs about $82 a month idle, up to $292 flat out; 200 dogs need 7 boxes at 30 each,
  $578 to $2,044 a month if always awake. It sleeps after 5 idle hours, so a quiet person pays far less.
- **Speed.** Best steady replies (5.9 s first reply, 2.1 s later) and no per-dog wake. Every dog on a box waits about
  44 s after that box restarts.
- **Security.** Dogs share one kernel and one machine, separated by uid and namespaces, not by a VM. A kernel or
  namespace escape reaches every dog of that person (only that person).
- **Reliability.** One box restart touches up to 30 dogs at once; one dog's build slows the others, which is what
  `run_on_computer` was made to avoid (cloud-computers.md:114-116).

### B. The box is for dogs that need a signed-in browser

Desktops, sign-ins and shared logins (`box_share share_login`) live on the box. Engines go to the pool; heavy commands
go to the dog's own computer or a task machine.

- **Code.** Split `onBox` into "screen on box" and "commands and engine on box"; `heavyRunBox` and `engineComputer`
  stop sending to the box. The box file and `box-default.ts` become opt-in per dog.
- **Cost.** One box per person with few dogs, plus per-dog computer hours only while a dog builds. The pool's cost is
  already paid.
- **Speed.** Browser work keeps the box's warm desktops. Engines get pool speed (84 ms warm). A heavy command waits for
  its computer to wake (5.6 to 5.8 s).
- **Security.** Shared sign-ins stay inside one box, which is their point. Builds and installs leave the shared kernel.
- **Reliability.** A box restart costs only browser dogs. Two systems stay in use for commands.

### C. The box is a warm start that hands dogs to their own computers

A new dog starts on the box so its first reply is quick; after it starts heavy work, or after some days, it moves to
its own computer.

- **Code.** A hand-off the other way from `box-migrate.ts` (box to computer), a rule for when to move, and a way to
  bring sign-ins along. The box keeps only new or light dogs.
- **Cost.** Per-dog computers for busy dogs (about $3.40 to $7.80 a month each at 2 awake hours a day on
  `standard-2`); one small box for new dogs.
- **Speed.** Quick first replies for new dogs; settled dogs pay a wake when they come back.
- **Security.** Long-lived dogs get VM separation again.
- **Reliability.** The move is a new path that can lose files or sign-ins; it must be proven like `box-migrate.ts` was.

### D. Retire the box

Every dog has its own computer; the pool runs engines.

- **Code.** Remove `PersonalBox`, `box-*.ts` on both sides, the box image and `BOX_STATE`; move the owner's dogs back
  with a reverse of `box-migrate.ts`. Shared sign-ins are lost.
- **Cost.** Pay per awake dog: 200 dogs at 2 hours a day, about $680 to $1,560 a month; nothing for idle dogs.
- **Speed.** Each sleeping dog waits 5.6 to 5.8 s to wake, sometimes 18.6 s; 200 dogs waking at once meet the task
  line cap (`TASK_MACHINES_MAX` 100).
- **Security.** One VM per dog, the strongest separation here.
- **Reliability.** No shared restart; but the 95% work on the box (handoff:19-22) is thrown away.

## Risks for any choice

- `onBox` decides by a file on the home; a lost file sends every dog back to per-dog computers without notice.
- The retire job depends on one Mac being awake with a drive mounted (handoff:20).
- The name "box" also means the Boat cloud backend in `server/index.ts` (`cloudBackend` `"box"`), which is a different
  thing; code and docs mix the two.
- No real-turn proof of every engine on the box yet (handoff:19), and `share_login` has not run live (handoff:21).

## Recommendation

Recommendation, for the owner to decide: **B**. Keep the box for what only it gives, warm signed-in browsers and
shared logins, and send engines to the pool and heavy commands to per-dog computers or task machines. That keeps
the measured speed where it matters, takes builds and installs off the shared kernel, and makes a box restart cost
only the browser dogs. If the owner prefers A for its steady speed, fix three things first: save every changed dog,
soften the 44 s restart for all dogs at once, and move the retire job off the Mac.

## Decision: B

The owner chose B on 2026-12-01. What changed in the home server:

- **Two places per dog.** The box file (`laterdog/box-screens.json`) now says, per dog, whether its browser is on the
  box (`dogs`) and, separately, whether its commands and engine are too (`work`, always a subset of `dogs`).
  `screenOnBox` decides the desktop, the computer tool's screen and `share_login`; `workOnBox` decides
  `engineComputer`, `jobComputer`, `heavyRunBox`, the computer tool's `exec`, shared box tools and the work-folder
  mounts (`server/laterdog/box-screen.ts`).
- **Dogs already on the box stay as they are.** A box file from before the split (version 1, no `work`) is read as
  every listed dog having its browser, commands, engine and files on the box, exactly as before. The first write keeps
  them in `work` explicitly (version 2). Nothing is moved, so no file, sign-in or desktop profile is lost.
- **New placements are browser only.** Switching a dog onto the box (`PUT /api/laterdog/box-screens/<dog>` with
  `{"box": true}`) puts only its browser there; its commands and engine stay on its own computer (or the pool when the
  pool is on for it). `{"box": true, "work": true}` also moves commands and engine; `{"box": true, "work": false}`
  takes them off the box while the browser stays; `{"box": false}` takes the dog off the box entirely.
- **No automatic placement.** New dogs no longer start on the box because another dog is there; the box is opt in per
  dog. `server/laterdog/box-default.ts` is gone.

Not done here: moving an existing dog's files from the box back to its own computer. A dog switched to `work: false`
keeps its old files on the box (its browser's home still sees them), while its commands start from its own computer.
