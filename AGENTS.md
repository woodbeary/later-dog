# later.dog agent notes

Always use pnpm instead of npm. Node 24+ is required.
Keep native backend limitations visible; fixture success does not qualify a live provider.

Use `cf` for Cloudflare account and zone work (DNS, rules, zone settings, gateways) and
Wrangler for container Workers. Change a container Worker only with a full `wrangler deploy`,
never by patching its settings through the API.

No comments in code. Say it with names, types and tests; only lines tools read
(lint and test directives) and the licence notices adapted code came with stay.
`scripts/no-comments.test.ts` fails on any other; `node scripts/no-comments.ts --write`
removes them.

Describe later.dog on its own terms. Name another product only where later.dog works
with it (an engine it runs, an app that connects to it), never as a model to follow or a
comparison, and never cite studies, captures or reference material. That holds for code,
tests, docs, commit messages and pull requests. `scripts/brand-links.test.ts` keeps known
names out; the attribution the licence requires stays in NOTICE.


Releases, live versions and how to resume a lane: [`docs/laterdog/finish-line.md`](docs/laterdog/finish-line.md).

Nothing merges to `main` until `pnpm gate`, or `pnpm gate --remote <branch>` which keeps the Mac
free, ends with `VERDICT: PASS` and exits 0 on a clean checkout of the branch with `origin/main`
merged in. The gate prints what it ran and names every gap. `PASS WITH GAPS` qualifies only
together with a second run that covers each named gap, with both runs named in the pull request.
`PARTIAL` and focused tests never qualify. `pnpm pr-check` is the fast answer on a branch and
never replaces the gate.

Before claiming a server or conversation change works, follow
[`docs/verification/README.md`](docs/verification/README.md). Always launch an
isolated fixture; never verify mutations against the user's live app or data.

The later.dog Dev app ([`docs/laterdog/dev-app.md`](docs/laterdog/dev-app.md)) runs this
checkout, and its dogs may be editing the app they are running in. A file saved under `src/`
changes the person's window within a second, so keep every save working and commit working
steps. `server/` and `electron/` changes wait for later.dog Dev → Restart later.dog Dev; ask
the person to choose it rather than quitting or restarting the app yourself, which ends your turn.

More specific `AGENTS.md` files override this note within their directories.
