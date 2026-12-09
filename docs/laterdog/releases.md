# Releases, trains and rollback

Server code reaches a Cloud home without a new image: a bundle of `dist-server` goes to the home's bucket, and the
pointer `dev-code/current.json` names it. The home's runtime (`deploy/laterdog/home/runtime/dev-code.mjs`) reads the
pointer every 3 s, waits until the turns already running finish (or, for a pointer marked `when: "away"`, until its
person has been away a while and no dog is working), and restarts only its server process on the new code. A bundle
that stops before it first answers is not started again, and the home goes back to the code it ran before.

Three commands do this from the repository:

```sh
pnpm train 490 491            # gate the pull requests together and land them on main, dev and staging
pnpm release when-quiet       # build origin/main and let the home take it once its person is away
pnpm release now              # the same, switching once the turns already running finish
pnpm release status           # which release the pointer names and which one the home runs
pnpm release rollback         # put back the release the current one replaced
```

Each takes `--session <file>` (default `~/.laterdog-dev-tools/my-home.session.json`, from `pnpm dev:connect`) or
`--home test-<name>` for a test home signed in under `LATERDOG_TEST_HOME_DIR`.

## A release

`pnpm release now|when-quiet [--commit <ref>] [--wait <minutes>]`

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
7. Waits until the home's health shows the new bundle (`now`: the runtime's 5 min hand-over plus 90 s; `when-quiet`:
   3 h, after which it leaves the pointer waiting and says so). Then it runs `pnpm diagnostics checks --since 10m` and
   prints what it says, or "checks not available" when this checkout's diagnostics has no checks view.
8. If the home started the bundle and went back to the code it ran before (its server pid changed while health still
   shows the old bundle), or a `now` release did not run within its limit, the command puts the previous pointer back
   and exits 1 saying which. Putting it back restarts the home's server once more, on the code the pointer names again.

## Rollback

`pnpm release rollback` reads the pointer's `replaces` and writes that pointer back exactly as it was, with what it in
turn replaced, so a second rollback goes one release further back. When the current pointer replaced none, rollback
removes it: a test home goes back to the code every test home shares, and a person's home keeps what it runs until it
restarts, then runs its image's server. A pointer written before releases recorded what they replaced cannot be rolled
back; release the commit you want instead.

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

1. Fetches each pull request's head (`pull/<n>/head`) and checks it is the head GitHub names.
2. Builds `claude/train-<time>-<numbers>` from `origin/main` in a worktree under `LATERDOG_BUILD_DIR/trains`, merging
   the heads in order; a conflict stops it and names the pull request.
3. Typechecks there (`tsc -b`, then the server with a 4 GB heap), pushes the branch and runs `pnpm gate --remote` on
   it, keeping the gate's logs beside the worktree.
4. Merges only when the gate's `results.json` says `PASS`, its `branchHead` is the train's head, and its `main` is the
   current `origin/main`; otherwise it names which of the three failed. `PASS WITH GAPS` and `PARTIAL` never merge
   here. The gate records full commit ids, so the head is proved exactly.
5. Puts one merge commit on main whose tree is the gated head's, then fast-forwards `dev` and `staging` to it; a branch
   with commits main does not have stays where it is and is named.
6. Deletes the merged pull requests' branches once GitHub shows them merged, deletes the train branch, removes the
   worktree.

`--trailer "Token: value"`, repeatable, adds a git trailer to the end of every merge commit the train makes, so whoever
ran it (a person, or a dog on any engine) is named in them, for example `--trailer "Run-By: dog heloc"`. A line that is
not a valid trailer stops the train before anything is fetched.

A train lands code on main; it does not release it. Release with `pnpm release when-quiet` afterwards.

## What needs a new image

Changes under `deploy/laterdog/home/runtime/` reach a home only with a new home image, which Cloudflare builds on every
push to main and a home moves to when its person is away. Everything under `server/` rides the bundle a release ships.
