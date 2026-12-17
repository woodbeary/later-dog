# Home images from GitHub to Cloudflare

A merge to `main` builds the Cloud home image on Cloudflare (Workers Builds), and each home moves onto it by itself:
only once its person is away, no dog is working, no routine is due, and its last save is clean. Nobody's Mac builds,
pushes or deploys an image, and no deploy restarts a home. The server and the window do not wait for that move: a
release carries both ([releases](releases.md)), and the image's own copies serve only a home with no release.

## Before this change

- Two Durable Object classes, `CloudHomeHost` (standard-1) and `CloudHomeHostLarge` (standard-4), run on the
  library container engine (`@cloudflare/containers`) under the `default` scheduling policy. Each class has one
  image, fixed in `wrangler.production.json`.
- A new image reached homes only through `wrangler deploy` from a Mac. Cloudflare then rolled the whole application:
  every home on that class restarted on Cloudflare's schedule, not its person's. `scripts/live-deploy.mjs` refuses
  such a deploy while anyone is active, but it runs on the Mac and can only wait for everyone at once.
- A home's saved files live in R2 under `homes/<state home>/`, where the state home is the `HOMES` object id of the
  machine (`objectIdFor(env.HOMES, machineId)`). The large class already uses the same state home, and the two
  classes hand a home between them with a claim (`src/handover.ts`): the side that claims asks the other to release,
  the other stops its computer (final save on SIGTERM), and the claim succeeds once that computer has exited.

## Designs considered

| Design | Who decides when a home takes a new image | Ruled out because |
|---|---|---|
| A. Keep the `default` policy and roll images app-wide, guarded by the live deploy check | Cloudflare's rollout, gated by a script on a Mac | A rollout restarts homes whose people are using them, so the check can only wait for everyone to be quiet at once; the check needs the Mac. Restarts are not harmless. |
| B. A scheduler outside the homes (a cron Worker, or a Mac poller) deploys when people are away | The scheduler | It duplicates each home's knowledge of its person (two writers of "is the person here"), and a deploy still restarts every home together. |
| C1. A new class beside the old ones, written as a copy of `host.ts` | Each home | Every home rule (handover, desk, wake guard, saves, routines) would live in two copies. |
| C3. Make the library engine start `durable_object` computers | Each home | The library's start path has no image map or instance choice, and its outbound routing assumes the `default` policy. Patching a dependency that Cloudflare no longer develops is a fork with one writer we don't control. |
| C4. Move the old classes themselves onto `durable_object` | Each home | It changes the live plumbing under Jacob's running home in place, and leaves no route back. |
| **C2. A new class, `CloudHome`, that shares every home rule with the old ones** | **Each home** | Chosen. |

### The chosen design

- `src/host.ts` exports `homeHost(engine)`, a mixin holding every home rule. The old classes are
  `homeHost(Container)` (the library engine, unchanged in behaviour). `CloudHome` is `homeHost(MachineHost)`.
- `src/machine-host.ts` (`MachineHost`) is the home-owned engine on `ctx.container`: it starts the computer with
  `ctx.container.start({ image, instance, labels, env, enableInternet })`, routes outbound hosts through the Worker's
  `HomeOutbound` entrypoint with `interceptOutboundHttp`, keeps the computer alive with `setInactivityTimeout`
  (re-armed when the object restarts), watches it with `monitor()`, and keeps its own alarm for schedules.
- `src/cloud-home.ts` (`CloudHome`) picks the image and size at each start: `ctx.container.images.home`, and
  `standard-4` for accounts in `LARGE_HOME_ACCOUNTS`, `standard-1` otherwise, labelled `size`.
- `src/home-move.ts` holds the decisions as pure functions; `src/home-routing.ts` decides which object is a home's
  front door.

Only the object the Worker routes a home to (its front door) may claim it. A `CloudHome` is the front door for the
accounts in `CLOUD_HOME_ACCOUNTS` (`*` lists every home); otherwise the old class of the home's size is. An object
that is not the front door never claims, so a stray request or alarm on the old object cannot take a moved home back.
Each object reads the list from the Worker version it runs, and an object with a running computer keeps the previous
version for about five minutes after a deploy (below). So the keep-up takeover also asks the object holding the home,
and never takes a home from one that counts itself the front door (`waits: front-door`). An old object that cannot
answer, as while the runtime resets it after a deploy, counts as holding the home: requests go to it, and the takeover
waits (`waits: no-answer`).

## Moving a home to a new image

A deploy only replaces the image map; it starts and stops nothing. Each always-on home's keep-up check (every 60 s)
compares the image and size it runs (`ctx.container.inspect()`) with what it would start now. When they differ, it
restarts only when every one of these holds:

| Condition | Read from |
|---|---|
| Its person is away: `present: false` | the home server's `/api/cloud/activity` (20 minutes since the person last sent, typed, answered a card or posted; `server/laterdog/person-around.ts`) |
| No work a restart would cut: `restartCuts: false` | the same answer (a turn, a running routine, or a job on a computer that does not outlive the home's server; a home server from before December 17 reports only `busy`, which also counts a server a dog left running on its own computer) |
| No routine is due within the clearance | `nextAt` in the same answer (`clearToRestart`) |
| The last save is clean | `/run/laterdog-save-status.json` read with `ctx.container.exec`: state `saved`, written in the last 3 minutes, nothing deferred or unsaved |

Then the home sends SIGTERM; the runtime makes its final save and exits, and the next keep-up starts it on the new
image. A home that sleeps takes the new image when it next wakes. Each reason it waits is logged once, for example
`moving to its new image waits: person-here`.

`inspect()` reports an empty image while a computer is starting and for one restored from a snapshot; the home then
does not move. A deploy also reaches a running home late: Cloudflare keeps a Durable Object on the previous Worker
version while work it is handling is in flight, and lets that version take new requests too. On the test homes every
object with a running computer kept the previous version for about five minutes after each deploy, until the runtime
reset it (`Durable Object reset because its code was updated.`); the computers kept running through it, and only then
did the home see the new image. An object that started its computer after the deploy was reset at the same five
minutes, though it already ran the new version. While an object resets, requests to it fail for some seconds (once,
14 s of the home server's checks for newly arrived messages, which it repeats every quarter second).

Limits, kept visible:

- A home server older than December 7 (PR 443) never reports `present`, so its home waits until it next starts on its
  own. On test homes the person's away time can be shortened with `HOME_PERSON_AWAY_MS`, which the home hands its
  server as `LATERDOG_PERSON_AWAY_MS`. The server launcher used to drop that name, so the setting never reached a
  Cloud home's server; it now passes it through. It is empty everywhere else, so it changes nothing for other homes.
- A home whose save status keeps unsaved files never moves by itself.
- Under `durable_object` every process in the container has root capabilities, whatever user it runs as.
- The policy is in beta. It has no `max_instances` and no placement constraints, so homes on `CloudHome` are not held
  to WNAM the way the old classes are.

## Handing a home over from its old class

1. Add the account to `CLOUD_HOME_ACCOUNTS` and deploy. The Worker now routes the home to its `CloudHome`.
2. While the old object holds the home and its computer runs, `CloudHome` forwards each request (and `summary`, `pair`,
   activity, work-folder control) to it, remembering the answer for 15 s. The person sees no change.
3. When the person is away, the old object answers and nothing is waiting in it, no dog is working and no routine is
   due, the always-on keep-up claims the home: the old object releases, stops its computer (final save) and the claim succeeds
   at the next keep-up after that computer has exited, so the home is down for up to a minute while nobody uses it. A
   sleeping home is taken over at its next visit. Two computers never run at once.
4. At the claim, `CloudHome` copies from the old object, then tells it what it took:

   | Carried | Why |
   |---|---|
   | queued messages (`desk-outbox`) and dropped messages (`desk-dropped`) | messages sent while the home slept are delivered once, by the new object |
   | owner keys, desk devices | the wake guard and the asleep desk keep recognising the person's devices |
   | the desk brain, `readyAt` | answers while asleep stay as good, and the home does not show "setting up" again |

   Not carried: the wakers list (looked up from the old object when needed), the record's state, email and Google
   route tokens (the new object makes its own and routes them to itself), the included-services key (granted again
   for the same account), pairing windows and answer checks. Saved files are not copied at all: both objects use the
   same state home in R2. The `HOMES` binding therefore stays forever, as the state namespace.
5. **Route back:** take the account off `CLOUD_HOME_ACCOUNTS` and deploy. The old object is the front door again and
   claims the home at the next visit (a request from the person's app, or the app's home check): `CloudHome` stops its
   computer (final save), and the old object starts once it has exited. Route back is the way out when something is
   wrong on `CloudHome`, so it does not wait for the person to be away; the person sees the home wake once. For about
   five minutes the `CloudHome` object may still run the version that lists the account; its keep-up then finds the
   old object counting itself the front door and leaves the home alone.

`HomesApi.remove` buries the old object, forgets the `CloudHome` and the large object, then removes the saved data.

## Images from GitHub to Cloudflare

`wrangler.production.json` gives `CloudHome` one named image, built from `./.builds/Dockerfile`. That file is
generated (and ignored by git) by `scripts/home-builds.mjs`: the repository `Dockerfile` without its `server` stage,
followed by `deploy/laterdog/home/Dockerfile` built `FROM cloud-home`, stamped with the commit.

Workers Builds runs on each push to `main`:

| Setting | Value |
|---|---|
| Root directory | `/` (the build context is the whole repository) |
| Build command | `pnpm install --frozen-lockfile --ignore-scripts && pnpm --dir deploy/laterdog/home install --ignore-workspace --frozen-lockfile` |
| Deploy command | `node scripts/home-builds.mjs` |
| Build variable | `SKIP_DEPENDENCY_INSTALL` = `1`, so the build command installs, without install scripts |
| Production branch | `main`; builds for other branches off |

`scripts/home-builds.mjs` deploys only inside Workers Builds and only for `main`. It refuses unless the old classes
name exactly the images they run live (`FROZEN_HOME_IMAGES`, checked against the config and against
`wrangler containers list`), so a Builds deploy never rolls an old class and restarts its homes. It then writes the
Dockerfile and runs a full `wrangler deploy --config wrangler.production.json`.

`scripts/live-deploy.mjs home` still works from a Mac and writes the same Dockerfile first, but a full deploy from
there builds the image with the Mac's Docker, which is what this change exists to avoid. Not tried: what a Worker-only
deploy (`--containers-rollout=none`) leaves in `CloudHome`'s image map. Until it is, deploy the home Worker only through
Workers Builds once any home is listed.

A build takes about six minutes from start to deploy, and the whole image builds in about four of them (4 vCPU, no
Docker layer cache between builds), well inside Workers Builds' 20-minute limit. If it ever comes close, split the
image: a base built rarely, and a thin top built on each push. The image is prepared before the Worker is uploaded,
so a build that stops there deploys nothing.

## The build on Cloudflare

Workers Builds builds `laterdog-home` from `woodbeary/later-dog`, branch `main`, with the settings in the table
above, under the trigger `Deploy main`; builds for other branches are off. It deploys with the account's existing
build token, whose API token may list the live container applications, push the image, upload the Worker, publish
its route and create the `CloudHome` application. Node comes from `.nvmrc` and pnpm from `packageManager`. Builds and
their logs are in the dashboard under Workers & Pages → `laterdog-home` → Deployments, and in the Builds API
(`/accounts/{account}/builds/...`).

To build without a push, start the trigger with a commit: `POST /accounts/{account}/builds/triggers/{trigger}/builds`
with `{"commit_hash": "<sha>"}`. A build started with only a branch stamps the image with the branch name instead of
the commit.

To set the build up again, connect the repository (`PUT /accounts/{account}/builds/repos/connections` with the GitHub
account and repository ids), create a trigger for the `laterdog-home` Worker's tag with the settings above and a
build token whose API token may edit Workers scripts, routes and Containers, then set the build variable. The
dashboard does the same under Workers & Pages → `laterdog-home` → Settings → Builds.

The first build ran on 2026-12-08 from `main` at `705f22dc4`, started by hand. It deployed Worker version `9573ecf6`
with every home Worker change merged since the previous live source, `84f50949ff2f`. Both old container applications
reported "No changes to be made" and kept their versions, and the `CloudHome` application was created with the image
`laterdog-home-cloudhome-home@sha256:af501a7e…`. Rollback of the Worker code: `wrangler rollback` in
`deploy/laterdog/home` to the previous version; the old images are untouched.

## Proof

On the test Worker `laterdog-home-test`, with the accounts `test-n1-cloud` and `test-n1-move` only, on 2026-12-07
(Pacific). Each step was a full `wrangler deploy`; the deploy output, Workers Logs lines and chat histories are listed
in the pull request.

- A `CloudHome` started its computer on image A at `standard-1` and answered a turn.
- Image B was deployed while a dog was working. The turn ran on to its end on the same computer. The home logged
  `waits: busy`, then `waits: person-here` until 20 minutes after the last message, then restarted on image B after a
  clean save; its whole history was there and the next turn answered.
- A home on `CloudHomeHost` was listed. Its requests went to the old computer while its person was there; 20 minutes
  after the last message the old computer saved and stopped, `CloudHome` started on image B a minute later, and the
  history came through with the next turn. Done twice, the second time on the code with the front-door hold.
- Taking the account off the list sent the home back to its old computer at the next visit (503 for about 20 s), with
  the turns made on `CloudHome` in its history. Done twice, the second time on the final code.
- Every deploy reported "No changes to be made" for both old container applications, and their running computers
  kept running.

On 2026-12-08, after the first build, the test Worker ran the image Workers Builds made. A new test account, listed on
`CloudHome` and in `LARGE_HOME_ACCOUNTS`, started its computer on that image at `standard-4` (4 vCPU, 12 GiB, 20 GB
disk) in WNAM and answered a turn in 14 s. It started five minutes after the test deploy rather than at once: its
`CloudHome` kept the previous Worker version, which did not list the account, until the runtime reset it. A listed
home that already runs on its old class is forwarded during that time; a newly listed home with nothing running
waits for the reset.

Not seen live: the `front-door` and `no-answer` holds (the home tests cover them), and a home whose person uses it from
the phone during a move.
