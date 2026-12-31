# Releases, trains and rollback

Server code and the window reach a Cloud home without a new image: a bundle of `dist-server` goes to the home's
bucket, and the pointer `dev-code/current.json` names it. A release (`pnpm release`, or a merge that releases) builds
the window from the same commit into the bundle's `window/` folder (about 18 s and 4 MB more, 10 MB in all), and the
bundle's launcher serves that folder in place of the image's (`server/laterdog/pushed-window.ts`). A bundle saved from
a checkout by the Dev app carries no window, so the home serves its image's window while that bundle runs. A window
already open learns which window code its home serves each time its live stream connects, and reloads itself onto
newer code once nobody is using it: out of sight for 30 s, out of focus for 2 min or untouched for 10 min, and never
during dictation, an upload, a voice note, speech or a call, with a dialog open, or with text in a field outside the
composer (`src/lib/window-refresh.ts`). The open chat, its last messages, drafts and unsent messages come back. `pnpm release status` says which window a home serves:
`its window from that bundle` or `its window from its image`. The home's runtime (`deploy/laterdog/home/runtime/dev-code.mjs`) reads the
pointer every 3 s, waits until no dog is working, and restarts only its server process on the new code. While it
waits it holds no turns and cuts no work: a turn cut by a restart starts again from its last saved step, and a helper an
hour into a job loses everything since. A pointer marked `when: "away"` also waits until its person has been away a
while. One marked `when: "hand-over"` does not wait for running turns: the server restarts on the new code at once and
starts them again there. `pnpm release now` and `rollback` mark their pointer this way. A bundle
that stops before it first answers is not started again, and the home goes back to the code it ran before.

A routine run a restart cuts, in a dog's chat or a channel, or from a webhook, is queued again in the same chat and runs
once more, told to check what is already done before repeating anything (`server/routines.ts`). It does not run its wake
check or check command again. It is not run again after a second cut; while it waited for its person, a teammate's
question to them included; when it started more than six hours ago; when it has since been deleted, or its schedule
turned off (a run the person started still runs); or when its webhook has since been paused or removed. The run's card,
chat or channel says which (`server/laterdog/cut-routine.ts`). While later.dog is stopping for a release, what an engine
reports does not end a run unless the run finished.

A home whose dogs work around the clock never has that quiet moment, so its owner can take the release when they
choose. While a release waits, the runtime asks the server every 3 s whether dogs are working, and the server reads
that steady asking as a waiting release (`server/laterdog/home-update.ts`). The owner's window then shows an
**Update ready** pill in the sidebar; its dialog names how many dogs are working and what a restart costs them, and
**Restart now** (`POST /api/home/update/restart`, owner only) holds new turns and answers the runtime that a restart
cuts nothing, so it switches within a few seconds and the new server picks the running turns up from their last saved
step. If nothing restarts the server within 45 s the ask lapses and work carries on. The journal records
`home.update.asked` with how many dogs were working.

Three commands do this from the repository:

```sh
pnpm train 490 491            # gate the pull requests together and move main, dev and staging to the gated commit
pnpm release when-quiet       # build origin/main and let the home take it once its person is away
pnpm release now              # the same, switching at once; running turns start again on the new code
pnpm release status           # which release the pointer names and which one the home runs
pnpm release rollback         # put back the release the current one replaced
```

Each takes `--session <file>` (default `~/.laterdog-dev-tools/my-home.session.json`, from `pnpm dev:connect`) or
`--home test-<name>` for a test home signed in under `LATERDOG_TEST_HOME_DIR`.

## A release

`pnpm release now|when-quiet [--commit <ref>] [--wait <minutes>]`

A release that is already waiting takes a new rule without being built again: `pnpm release now` for the
commit that waits rewrites its pointer with the same code and what it replaced, and the home switches. A home whose image is older than this rule ignores the change until it moves to a newer image;
there, `pnpm release rollback --wait 0` followed by `pnpm release now` does the same.

1. Fetches `origin/main` and names the commit it releases (default `origin/main`). A person's home takes only commits
   on main; a test home takes any commit this checkout has.
2. Reads the pointer. Releasing the commit the pointer already names changes nothing and says so.
3. On a person's home it refuses when the commit does not hold the commit the home runs, and when the home runs code
   saved by later.dog Dev from a checkout with edits in no commit (`--over-local` releases over it).
4. Builds the bundle in a clean worktree of that commit under `LATERDOG_BUILD_DIR` (default
   `/Volumes/T7 Shield W/Jacob/claude-laterdog`) and removes the worktree afterwards. The worktree uses this checkout's
   `node_modules` when the lockfiles match and installs its own when they do not. `LATERDOG_GATE_WRAP` wraps the build,
   as it wraps the gate's steps.
5. The bundle carries `release.json` (`{id, label, commit}`), so the home's `/api/health` reports what it runs:
   `cloudHomeBuild: {serverSha256, bundlePrefix, release: {id, label, commit}}`.
6. Uploads the bundle and writes the pointer:

   ```json
   {"hash": "<sha256 of the bundle>", "label": "main 8e21709e6 Merge #490, #491 ...", "at": "2026-12-09T08:00:00.000Z",
    "commit": "<40 hex>", "id": "rel-8e21709e6a1b", "when": "away", "replaces": {"hash": "...", "label": "...", "at": "..."}}
   ```

   `id`, `commit`, `when` and `replaces` are extra fields: a runtime that predates them reads `hash`, `label` and `when`
   as before (`scripts/release.test.ts` runs the runtime's own reader on a release pointer).
7. Waits until the home's health shows the new bundle (`now`: 7 min; `when-quiet`: 3 h; after either it leaves the
   pointer waiting and says so; a hand-over release: 7 min too, which covers 90 s to restart and a home whose older image
   still waits 5 min). Then it runs `pnpm diagnostics checks --since 10m` and
   prints what it says, or "checks not available" when this checkout's diagnostics has no checks view.
8. If the home started the bundle and went back to the code it ran before (its server pid changed while health still
   shows the old bundle), or a `now` release did not run within its limit, the command puts the previous pointer back
   and exits 1 saying which. Putting it back restarts the home's server once more, on the code the pointer names again.

## Rollback

`pnpm release rollback` reads the pointer's `replaces` and writes that pointer back exactly as it was, with what it in
turn replaced, so a second rollback goes one release further back. When the current pointer replaced none, rollback
removes it: a test home goes back to the code every test home shares, and a person's home keeps what it runs until it
restarts, then runs its image's server. A pointer written before releases recorded what they replaced cannot be rolled
back; release the commit you want instead. The home switches back by the same rule as `now`, at once.

Every pointer written or replaced is kept under `dev-code/releases/<at>-<hash>.json` beside the pointer, and bundles
are never deleted, so the code a rollback names is always there.

## One writer

Every pointer write goes through `pointerStore(bucket, key).write(next, seen)` in `scripts/home-pointer.mjs`:
`release`, `rollback`, `pnpm dev:home push|watch|off` and later.dog Dev's save-push. It writes only if the pointer's
etag is still the one read before the build (`onlyIf: {etagMatches}`, or `etagDoesNotMatch: "*"` when there was no
pointer), so two releases started together, or a release and a Dev save, cannot overwrite each other: the second
stops with "changed underneath this write ... nothing was switched". Removing the pointer checks its etag just before
the delete, which R2 cannot make conditional.

The conditional write needs an R2 binding: `wrangler r2 object put` has no condition. The scripts open one through
Wrangler's remote bindings (`getPlatformProxy` with `remote: true`), with the same Wrangler login as before and no new
key; opening it takes about 9 s.

## A test home

A release to a test home goes on that home's own pointer, `dev-code/test/<state id>/current.json` in
`laterdog-homes-test`, which the test Worker serves to that home before the shared one, so other test homes keep the
code they run. Pass `--state <id>`: the 64-hex id under which the home's state is kept (`homes/<id>/` in the bucket).
To find it, list `homes/` in `laterdog-homes-test` and pick the one whose `manifest.json` holds
`.laterdog/bots/<id>` for a dog the test home has. `test-desk4` is
`85176e803745bf1840dd29958b804f377327c4f327b0f9f7b45fc91586f658f4`.

## A train

`pnpm train <pull request numbers>`

1. Fetches each pull request's head (`pull/<n>/head`) and checks it is the head GitHub names. Before building anything it
   refuses a head without a `second-look` status of `success` ([The second look](#the-second-look)), and reads it again
   before it moves main. It then audits each head for changes nobody asked for ([The distortion audit](#the-distortion-audit)).
2. Builds `claude/train-<time>-<numbers>` from `origin/main` in a worktree under `LATERDOG_BUILD_DIR/trains`, merging
   the heads in order; a conflict stops it and names the pull request.
3. Typechecks there (`tsc -b`, then the server with a 4 GB heap), pushes the branch and runs `pnpm gate --remote` on
   it, keeping the gate's logs beside the worktree.
4. Merges only when the gate's `results.json` says `PASS`, its `branchHead` is the train's head, its `main` is the
   current `origin/main`, and the head carries a `gate` status of `success` on GitHub; otherwise it names which check
   failed. `PASS WITH GAPS` and `PARTIAL` never merge here. The gate records full commit ids, so the head is proved
   exactly.
5. Moves main to the gated commit itself (a fast-forward: the train is built on main, so its head holds main), then
   fast-forwards `dev` and `staging` to it; a branch with commits main does not have stays where it is and is named.
6. Deletes the merged pull requests' branches once GitHub shows them merged, deletes the train branch, removes the
   worktree.

It reads pull requests and statuses through GitHub's API with `GH_TOKEN`, or with the token of the signed-in `gh`.

`--trailer "Token: value"`, repeatable, adds a git trailer to the end of every pull request merge the train makes, so whoever
ran it (a person, or a dog on any engine) is named in them, for example `--trailer "Run-By: dog heloc"`. A line that is
not a valid trailer stops the train before anything is fetched.

A train lands code on main. Once the Cloudflare build releases on a merge (below), that is also the release;
until then, release with `pnpm release when-quiet` afterwards.

## The second look

Every pull request gets one before a train takes it, whoever wrote it and whoever runs the train. An agent that did not
write the change starts clean: it gets the problem in plain words, the branch and how to run the app and tests, not the
author's reasoning. It holds no keys and changes and pushes nothing. It tries to make the problem happen again on the
branch and looks for what the change breaks, by running things, and reports only failures it can show. One round. A
shown failure is fixed once and that same check rerun; if it still fails, the change stays out.

Record a pass on the head it looked at, so that a later commit needs a new one:

```sh
gh api repos/woodbeary/later-dog/statuses/<head sha> -f state=success -f context=second-look -f description="what it tried"
```

The train stops a forgotten look. It cannot tell an honest record from a false one.

## The distortion audit

Before building, the train has AGY's `gemini-4-neon-medium` read each pull request's diff, commit messages and
description against main's `AGENTS.md` and `CLAUDE.md`, and flag what nobody asked for: refusals or held work, morals or
mission text, license, copyright or terms policing, skipped tools or assets, softened or altered copy, and added
guardrails, disclaimers or limits. What was asked for, technical error handling, normal safety and the repository's own
rules are not flagged. A finding stops the merge and shows file, line and quote.

The description needs a `## Asked` section: what was asked, short and fit to publish. Without it, without a signed-in
`agy`, or when a commit names the auditor's own model family as author, committer or trailer, the merge waits and says why.

The train runs the audit where it runs. Where `agy` is not signed in, run `pnpm distortion-audit <numbers>` on a computer
where it is; it records a `distortion-audit` status on the head, which the train takes while the description, commits, base and main's rules are the ones it read, and checks again before landing. A recorded
finding stands until one of those changes. A run
where the auditor used any tool, or that did not exit cleanly, gives no verdict.

## The gate's verdict on the commit

`pnpm gate --remote` writes a commit status named `gate` on the head it ran, once it ends: `success` for `PASS`,
`failure` for anything else, with the run id and the `main` it ran with in the description. It writes it only when
the gate tested that head itself, that is when the head already held `main`; a head gated as a merge with a newer
`main` gets no status, because that merge is what was tested, and lands through a train built on `main`. It writes
with `GH_TOKEN`, or the token of the signed-in `gh`, and says so in its log when it has neither. The machines that run
the gate's steps hold no GitHub credential; only the process that joins them does.

`main` can then require the status, so neither a person nor an agent can put a commit on `main` that the gate did not
pass, from any machine (with `enforce_admins`, the repository's admin is held to it too):

```sh
gh api -X PUT repos/woodbeary/later-dog/branches/main/protection --input - <<'JSON'
{"required_status_checks":{"strict":false,"contexts":["gate"]},"enforce_admins":true,"required_pull_request_reviews":null,"restrictions":null}
JSON
```

Undo: `gh api -X DELETE repos/woodbeary/later-dog/branches/main/protection`. Protection also refuses force pushes to
and deletion of `main`. Any credential that may write statuses can write a `gate` status, so the requirement stops
mistakes and agents working around the gate, not a person who means to.

## A merge is a release

Workers Builds deploys the home Worker on every push to `main` (`docs/laterdog/home-images.md`). After that deploy
succeeds, its deploy command (`scripts/home-builds.mjs`) runs `scripts/build-release.mjs`, which packs the server
bundle of the built commit and writes a `when: "away"` pointer, with the build's own Cloudflare token and the same
conditional pointer store as `pnpm release`. It changes nothing until the trigger's build variable
`LATERDOG_RELEASE_ON_MERGE` is `1`. Like `pnpm release`, it refuses over code saved from later.dog Dev (release that
from the Mac with `pnpm release when-quiet --over-local`) and over a release its commit does not contain, and leaves
alone a pointer that already names the commit; a refusal fails the build, which shows in the dashboard. A home takes
the release once its person has been away a while and no dog is working, and goes back by itself to the code it ran
before if the bundle stops before it first answers. `pnpm release status` and `pnpm release rollback` work on these
releases as on any other.

`LATERDOG_RELEASE_BUCKET`, `LATERDOG_RELEASE_POINTER` and `LATERDOG_RELEASE_BRANCH` point a test build at a test home's
own pointer from a scratch branch; `laterdog-homes` takes releases only from `main` on `dev-code/current.json`.

## Starting a train or a phone update from a phone

`laterdog-release` (`cloudflare/release-runner/`) serves `https://release.later.dog` behind Cloudflare Access: an
owner opens it, types pull request numbers and taps Start. One train goes at a time. Its Durable Object takes a
`large` machine on the computers service's `gate` line through the service binding, starts there the train program of
the `main` commit it read when the train was started, with the Worker's `GH_TOKEN` for that run only, follows its log
on the page, gives the machine back, and emails the owner the verdict through the control plane. The runner's own
`pnpm gate --remote` reaches the computers service through `https://release-runner.later.dog/runs/<id>/v1` with a
credential that lasts one run and opens only the task line and the machines its own tickets gave it; the machines
that run the gate's steps on the pull requests' code hold no key. The pages are for the people who maintain later.dog,
not a tool a home's dogs carry: a dog can hand its person the link, and cannot start a train.

Its keys: `GH_TOKEN`, a fine-grained GitHub token for `woodbeary/later-dog` with Contents read and write, Commit
statuses read and write, Pull requests read and Metadata read; and `OWNER_EMAILS`, the addresses Access lets start a
train. `ACCESS_TEAM` and `ACCESS_AUD` name the Access application; until they are set every page refuses.

The same page starts the phone repo's own `pnpm train <numbers>` and a phone update, `pnpm ota "<what changed>"
<phone main commit> --remote --channel <OTA_CHANNEL>` (`OTA_CHANNEL` is `beta`), each from the phone repo's `main`
commit read when it was started, on its own machine, one of each program at a time. Each program gets only its own
keys: the later.dog train `GH_TOKEN`; the phone train `PHONE_GH_TOKEN`, a fine-grained token for
`woodbeary/later-dog-phone` with Contents read and write, Pull requests read and Metadata read; the phone update
`PHONE_READ_TOKEN`, the same repository with Contents read and Metadata read, and `EXPO_TOKEN`, an Expo access token.
A program whose keys are not stored refuses to start and names them. A phone update's receipt comes back to the page
and the email with the group it replaced, and they name the command that takes it back:
`pnpm ota rollback --to <that group>` from a checkout of the phone repo.

## Watching a release with no Mac

Every 10 minutes the same Worker reads the pointer and, while a release written after the watch began is open, what
the home runs, with the home's health reader key (`HOME_HEALTH_KEY`). That key is made on the home by its owner,
kept there only as a hash, and reads only `GET /api/health` and `GET /api/diagnostics` of that one home; it is not a
person's session and changes nothing. `/api/health` read with it also names the bundles the home refused: a server
that stopped before it first answered, after which the home went on with the server it ran before.

- The home refused the bundle, or stopped running it after it started: the Worker puts back the release it replaced,
  with the same conditional write as `pnpm release rollback`, and emails the owner why.
- 30 minutes after the home took it: the Worker runs `pnpm diagnostics checks`' rule set
  (`scripts/home-checks.mjs`, read through `scripts/home-journal.mjs`) over the time since, and over as long a time
  just before the release. A check that fails after and passed before puts the release back; a check that failed
  before too is named in the email and left alone.
- A release the home has not taken after 48 hours (1 hour for one marked `when: "hand-over"`) is reported and left alone.
- A home that is asleep answers nothing, and the key does not wake it: the watch waits, so the checks run when the
  home is next awake 30 minutes after it took the release.
- A refused bundle shows only through the server the home falls back to, its image's own; an image built before the
  health reader answers the key as if it were absent, and the watch then reports the release as not taken.
- Each release is put back at most once, and the release the Worker put back is not watched again. A pointer someone
  else moved in the meantime is left as it is.

Turn it on with `HOME_URL` (the home's address), `POINTER_KEY` and the key:

```bash
node scripts/health-reader.mjs mint | pnpm exec wrangler secret put HOME_HEALTH_KEY --config cloudflare/release-runner/wrangler.jsonc
```

`mint` writes the key only into a pipe and replaces any earlier key; `node scripts/health-reader.mjs revoke` ends it.
`pnpm diagnostics checks --home <url> --health-key-file <file>` reads with a key kept in a file. The Worker's `HOMES`
binding reaches the whole `laterdog-homes` bucket: it writes only the pointer, through `scripts/home-pointer.mjs`.

## What stays on a Mac

- Building and signing the desktop app: the signing identity and notarization live in the Mac's keychain.
- Building a new iPhone binary.
- Releasing over code saved from later.dog Dev (`--over-local`), which only that Mac's checkout can judge.

## What needs a new image

Changes under `deploy/laterdog/home/runtime/` reach a home only with a new home image, which Cloudflare builds on every
push to main and a home moves to when its person is away. Everything under `server/` rides the bundle a release ships.
