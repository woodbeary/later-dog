# Cloudflare review, 2026-12-01

A read of the code, Wrangler files and docs on `main` (d5cf2bc6). Nothing was run against the account. "Live" below
means "the config the docs say is deployed", not something checked on Cloudflare.

`git ls-files | grep -E 'wrangler\.(toml|jsonc?)$'` finds six files. Six more Wrangler files end in
`.production.json`, `.bootstrap.json`, `.test.json` or `.coordinator.jsonc`, and two of them are the ones production
deploys from. They are included here.

## What there is

| Worker | Files | What it does | Bindings (secrets by name) | Deploy and roll back | Tests |
| --- | --- | --- | --- | --- | --- |
| `laterdog-control-plane` | `cloudflare/control-plane/wrangler.{jsonc,production.json,bootstrap.json}` | Accounts at `accounts.later.dog`: sign-in, installations, managed tunnels and DNS, Cloud home slots, waitlist, Google link. Cron every 5 min. | D1 `DB`, `send_email` `EMAIL`, service `HOMES` to `laterdog-home`. Secrets `BETTER_AUTH_SECRET`, `CLOUDFLARE_API_TOKEN`, `GOOGLE_CLIENT_SECRET` | `wrangler deploy --config wrangler.production.json` (google-setup.md:26). Bootstrap file drops `HOMES` for a first deploy. No rollback written. | 14 files in `test/` |
| `laterdog-composio` | `cloudflare/composio-broker/wrangler.jsonc` | Holds the shared Composio key; gives each installation its own session and Connect Links. On workers.dev. | D1 `DB`, two rate limits. Secret `COMPOSIO_API_KEY` | `pnpm broker:deploy` after D1 migrations (its README:13-16). No rollback written. | `src/index.test.ts` |
| `laterdog-supervisor` | `deploy/laterdog/cloudflare/wrangler.jsonc` | Cloud job supervisor in one `standard-3` container behind one Durable Object; state backed up to R2. Cron watchdog. | DO `SUPERVISOR` + container, R2 `STATE` (`laterdog-state`), service `COMPUTERS`. Secrets `LATERDOG_TOKEN`, `LATERDOG_BACKUP_KEY`, `GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN*` | `wrangler deploy`; `/admin/restart` (cloudflare.md:94). No rollback written. | None beside it; `server/laterdog/dog-access.test.ts`, `wakeups.test.ts`, `scripts/laterdog-trace-worker.test.ts` reach its files |
| `laterdog-computers` | `deploy/laterdog/computers/wrangler.jsonc` | `cloud.later.dog`: per-dog computers, task machines, the engine pool, the personal box, trials, plan billing, included AI, noVNC. | Containers `DogComputer` (desktop, task), `PoolHost`, `PersonalBox`; DOs `REGISTRY`, `TRIALS`, `TASK_LINE`, `POOL_LINE`; R2 `BOX_STATE`; `AI`; three rate limits; assets. Secrets `COMPUTERS_KEY_SHA256`, `OWNER_KEY_SHA256S`, `DESKTOP_SIGNING_KEY`, `TURNSTILE_SECRET_KEY`, `TRIAL_NETWORK_KEY`, `XAI_API_KEY`, `ELEVENLABS_API_KEY`, `SQUARE_ACCESS_TOKEN` | `scripts/deploy.sh` or `pnpm deploy`; `deploy:worker` skips the image rollout. Rollback by Worker version, written only in handoff-2026-11-30.md:38. | 58 files in `test/` |
| `laterdog-home` | `deploy/laterdog/home/wrangler.{jsonc,production.json,bootstrap.json}` | Cloud homes at `*-home.later.dog`: one container per person (`standard-1`, or `standard-4` for listed accounts), saved to R2. | Containers + DOs `HOMES`, `HOMES_LARGE`; R2 `STATE` (`laterdog-homes`); services `COMPUTERS`, `ACCOUNTS`, and `COORDINATOR` (production file only). Secret `HOME_SECRET` | `wrangler deploy --config wrangler.production.json`; rollback by version with the same config (verification/workspace-release-2026-11-13.md:12). | 60 files in `test/`, incl. `config.test.ts` |
| `laterdog-coordinator` | `deploy/laterdog/home/wrangler.coordinator.jsonc` | Per-dog and per-chat objects that hold the chat record for homes. No route; reached through `COORDINATOR`. | DOs `DOGS`, `PERSON_INDEX`, `DOG_INDEX`, `CHATS`; R2 `HISTORY_BLOBS` (`laterdog-homes`) | Rollback by version, only in handoff-2026-11-30.md:37. | `coordinator`, `chat-queue`, `dog-objects`, `person-index` tests in home `test/` |
| `laterdog-home-test` and `-test-driver` | `deploy/laterdog/home/wrangler.test.json`, `deploy/laterdog/home-test-driver/wrangler.json` | Staging homes at `*-hometest.later.dog` and a token-guarded driver for `test-*` accounts (finish-line.md:359). | Home: as above with R2 `laterdog-homes-test`, SSH on. Driver: service `HOMES`. Secret `DRIVER_TOKEN` | Not written in a doc | Home config test covers the image pin |
| Edge (not a Worker) | `deploy/laterdog/edge/*.json` | Zone rate limits, managed rules, bots, AI Gateway, DNS, workers.dev checks. | n/a | `scripts/edge-apply.mjs`, with a snapshot rollback (edge.md:226-245) | `scripts/edge-apply.test.ts` |

Placement (where each piece runs, and the shared US West hint every Worker uses since 2026-12-04): [placement.md](placement.md).

## Findings, most impact first

1. **The home Worker's default file is not what production runs.** `deploy/laterdog/home/wrangler.jsonc:38-41` has no
   `COORDINATOR` binding and `:42-52` no `EDGE_ROUTES` or `EDGE_ADMISSION`; `wrangler.production.json:76-80,92-93`
   has them. `package.json`'s `deploy` script is a bare `wrangler deploy`, which reads `wrangler.jsonc` and builds the
   image from `./Dockerfile` instead of the pinned digest. One deploy without `--config` would turn off the coordinator
   routes for every home. `test/config.test.ts` checks containers and some vars, not services or edge vars.
   Next: point `deploy` at the production file, and add a parity test for services and `EDGE_*`.
2. **Control plane files disagree.** `cloudflare/control-plane/wrangler.jsonc:16` sends from `noreply@later.dog`,
   production `:18` from `noreply@auth.later.dog`; `:25` reclaims tunnels (`on`), production `:27` only observes;
   `secrets.required` lists `CLOUDFLARE_API_TOKEN` only in the `.jsonc`. Its README:416-440 still calls the checked-in
   file "non-deployable scaffolding". Next: decide which values are true, make the `.jsonc` match or say it is a
   template, and rewrite the README section.
3. **Box dogs without an open desktop are saved only on close or a planned restart.** `computers/src/box.ts:404-411`
   saves every 10 minutes, but only `status.desktops`. Other dogs are saved at `:264` (desktop close) and `:118`
   (restart for a new image). A platform stop keeps nothing that was not saved (computers README:919-920 says the same
   of per-dog computers), so a dog using only its engine and commands on the box can lose everything since it last
   closed a desktop. Next: save every dog whose
   home changed, not only dogs with a screen open.
4. **Staging homes call production services.** `wrangler.test.json:83-91` binds the live `laterdog-computers` and
   `laterdog-control-plane`. Test homes' computers, pool hosts and box count against production limits and billing.
   Next: say so in dev-loop.md, or give staging its own computers Worker.
5. **No deploy and rollback runbook.** Rollback commands exist only in handoffs and verification notes; none for the
   supervisor, control plane, broker or test Workers. cloudflare.md covers the supervisor alone. Next: one table in
   cloudflare.md with each Worker's deploy command, config file, image pin and rollback.
6. **The Cloudflare docs describe an older system.**
   - deployment.md:203 says Cloudflare compute stays off until a budget is written; cloudflare.md:7-31 budgets only
     the supervisor. Computers, homes, pool and box run with costs only in computers README:747-765.
   - cloudflare.md:3-5 and :52-53 say the image is built from `deploy/laterdog/Dockerfile` at deploy; `wrangler.jsonc:12`
     pins a registry digest, and how that digest is made is not written. cloudflare.md:112 says no always-on server
     exists; Cloud homes are one.
   - cloud-computers.md:15-43 and :101-110 describe one computer per dog and an order of work "in progress since
     2026-10-08"; the pool, task line and box are not mentioned. README.md:104-105 says every dog gets its own
     computer, but new dogs on a box home start on the box (`server/laterdog/box-default.ts:22-24`).
   - cloud-computers.md:114-120 sends heavy commands to a dog's own computer so one dog cannot starve the rest; on the
     box, `server/computers.ts:543-547` sends them to the shared box.
   - computers README:182,200,203 says pool hosts are `standard-3`, at most 4, $0.076 an hour; `pool-policy.ts:5`
     uses `standard-4` and `wrangler.jsonc:70` allows 40.
   Next: one pass over these four pages; the box options paper ([box-role-options.md](box-role-options.md)) settles
   what the box is for first.
7. **Secrets are not declared for the two container Workers that need the most.** `computers/wrangler.jsonc` and
   `cloudflare/wrangler.jsonc` have no `secrets.required`, while their code reads the eight and four names above. A
   missing one shows up at request time. Next: add `secrets.required` (it uploads no values).
8. **Box and pool objects have no tests of their own.** `computers/src/box.ts` (442 lines, save, restore, restart) and
   `pool-host.ts` are reached only through fakes in `test/box-guard.test.ts` and `test/pool-line.test.ts`. Next: unit
   tests for save coverage (finding 3) and restart, using the existing fakes.
9. **Small drift.** Compatibility dates 2026-08-18 (broker), 2026-08-25 (control plane), 2026-10-01 (the rest);
   `nodejs_compat` only on the first two. Wrangler `4.123.0` at the root, `4.125.0` in the control plane, `^4.148.0`
   with separate lockfiles in `deploy/laterdog/*`. `BOX_DOGS_PER_BOX` is 200 in code (`box-routes.ts:22`) and 30 in
   `wrangler.jsonc:71`. The task image lives in the `laterdog-computers-pool` repository (`wrangler.jsonc:18`) next to
   the real pool image (`:26`). Next: align dates and Wrangler when each Worker next deploys; rename the repository.
10. **Shared and circular wiring is unwritten.** Home `STATE` and coordinator `HISTORY_BLOBS` are the same bucket,
    `laterdog-homes`; control plane and home bind each other, which is why the bootstrap files exist. Neither is
    explained in a doc. Production files also carry the account, zone and D1 ids and the owner's account id in a
    public repo; none is a secret, but each names the live account. Next: two lines in cloudflare.md; decide whether
    the ids should move to deploy-time variables.

No dead Workers were found: every Worker above is named by a deploy note or a binding. The supervisor and the home
both bind `laterdog-computers`, which is expected.
