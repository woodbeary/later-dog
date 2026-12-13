# Deploying the home and computers Workers

A deploy of `laterdog-home` or `laterdog-computers` can restart people's homes and their dogs' computers. Both go out
only through one script, which first checks that nobody is using them:

```bash
node scripts/live-deploy.mjs home
```

```bash
node scripts/live-deploy.mjs computers
```

`pnpm run deploy` (and `deploy:worker`, `dry-run`) in either package, and the computers `scripts/deploy.sh`, call the
same script. Add `--check-only` to see the answer without deploying. Other options go to `wrangler deploy` as they are.
`home` deploys `wrangler.production.json` unless `--config` names another file.

## What it checks

A deploy that rolls containers (the default, or `--containers-rollout=immediate`) goes ahead only when all of these hold.
Otherwise it prints each reason and stops before Wrangler runs.

| Check | Where the answer comes from |
|---|---|
| Nobody has sent a message or started typing one in the last 20 minutes | Workers observability for `laterdog-home`: `POST /api/bots/<dog>/messages` and `POST /api/bots/<dog>/warm` that came from outside Cloudflare, newest per home. |
| No turn is running in any home that is up | Every active instance of `laterdog-home-cloudhomehost` and `-cloudhomehostlarge` (`cf containers applications instances list`), asked through the live Worker's `HomesApi.activity`, which reads each home's own `/api/cloud/activity`. A home that cannot answer counts as busy. |
| A prepared instance already waits in the region the container will start in | `cf containers applications list`: `health.instances.healthy` of each `default`-policy container, and its live `constraints.regions` against the config's. A deploy that changes the region is refused, because its prepared instances are still in the old one. |

Computers (`DogComputer`, `PoolHost`, `PersonalBox`) and `CloudHome` run beside their Durable Object (the
`durable_object` scheduling policy). No rollout restarts them: a deploy gives their objects the new image map, and
each object starts the new image itself. A pool host keeps serving until a host on the new image is ready beside it,
then drains (computers README, warm engine pool), and `CloudHome` moves once its person is away. Every container of `laterdog-computers` runs this way, so its deploys skip these checks
and go ahead at once, and the script says why. A `laterdog-home` deploy is still checked, for its two `default`-policy
apps.

`--dry-run` and `--containers-rollout=none` skip the checks: Cloudflare leaves the images and running container
instances as they are. With `none`, Wrangler also keeps the image map of the deployed versions, so a new image needs a
deploy without it. A Worker-only deploy still restarts the Worker's Durable Objects.

## Objects take new code within five minutes

A deploy reaches an idle Durable Object at its next request. An active one keeps its old code until it rests, for at
most 5 minutes (Cloudflare defers code updates by default since 2026-10-30), then restarts on the new code and closes
the WebSockets it holds. The home's pool link reattaches and resumes from the last frame it read
(`server/laterdog/pool-opener.ts`). Pool hosts, checked every 30 seconds, take the full 5 minutes.

For that long, an object on the new code can call one still on the old code, in either direction. A call between
objects therefore uses only methods and fields the deployed code already has. A new method ships first with nothing
calling it, and its callers follow in a later deploy. A new field is optional to whoever reads it.

On 2026-12-09 at 00:08Z, the pool line called a new `report` method that its host's old code did not have. It took
the errors for a silent agent and kept its only host out of use until the host took the new code at 00:13:16. Now a
ready host that cannot take a check stays as it was, and the line logs `[pool] <id> could not take its check, so it
stays as it was: <error>`. A missed check names its reason: `[pool] <id> missed check <n> of 3: <reason>`.

## A plain `wrangler deploy` of the live home refuses

`wrangler.production.json` and `wrangler.bootstrap.json` have a build step,
`node ../../../scripts/live-deploy.mjs --build-hook laterdog-home`. It fails unless the script above started Wrangler,
so `wrangler deploy --config wrangler.production.json` stops before anything is uploaded.

Limits:

- The home and computers `wrangler.jsonc` files do not carry the build step. With a custom build, `wrangler types`
  writes untyped Durable Object namespaces, and the Workers stop typechecking. A plain `wrangler deploy` in
  `deploy/laterdog/computers`, or in `deploy/laterdog/home` with its default config, is therefore not stopped at build.
  The package scripts are, and `scripts/live-deploy.test.mjs` fails if either package calls Wrangler's deploy directly.
- Home server code released with `pnpm release` ([releases.md](releases.md)) restarts the home's server process, not its
  container. `pnpm release now` switches as soon as no dog is working and never cuts work already running (`--hand-over` hands
  turns still running after 5 min over, for a fix that cannot wait); `pnpm release when-quiet` waits until
  its person has been away a while and no dog is working.
- `HomesApi.activity` exists only once a `laterdog-home` Worker built from this code is live. Until then every running
  home answers "cannot tell", and a container rollout is refused. Deploy the Worker with
  `--containers-rollout=none` first.

## December 4, 2026

The check exists because a `laterdog-home` deploy at 23:00:05 UTC restarted Jacob's home while he was in a chat. Only
`busy` from `/api/bots` was checked, which counts running turns, not a conversation between turns. The container also
moved to a region where no prepared instance was waiting, so the home was down until 23:09:56.

`node scripts/live-deploy.mjs home --check-only --as-of 2026-12-04T22:59:54Z`, run against the same account
afterwards, refuses: he had typed in that chat less than a minute before.
