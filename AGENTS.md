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


Work in progress, its gates, and how to resume any lane: [`docs/laterdog/finish-line.md`](docs/laterdog/finish-line.md). Read it before starting.

Nothing merges to `main` until a complete `pnpm gate` run (`scripts/merge-gate.mjs`) on a
clean checkout of the branch, with `origin/main` fetched and merged in, ends with the line
`VERDICT: PASS` and nothing after `PASS` but the commits, and exits 0. The gate runs typecheck,
lint, the desktop node tests, the broker tests, the
packaged-server check, the vitest suite in sixteen parts, the tests in `deploy/laterdog/home`,
`cloudflare/control-plane` and `deploy/laterdog/computers`, and the type checks of the evals and of
each Cloudflare Worker package (the broker, home, control plane, computers and supervisor, each by
its own `check` script). A run with `LATERDOG_GATE_OFFLINE=1`,
`LATERDOG_GATE_NO_BROWSER=1` or a non-empty `LATERDOG_GATE_UNAVAILABLE` ends with
`VERDICT: PASS WITH GAPS` and names each gap; it qualifies only together with a second run, on a
machine without those gaps, that covers each named gap, and the pull request names both runs. A
`--only` run is `PARTIAL` and never qualifies. Focused tests alone never qualify a merge.
`pnpm gate --remote <branch>` qualifies the same way and keeps the Mac free: it runs the same
steps on 4-processor task machines of the computers service, one suite part per machine, on the
pushed head of the branch with `origin/main` merged in, streams each step's line, joins the
machines' results into the same verdict and exits with the same code. Several remote runs can go
at once; logs and `results.json` land locally ([docs/verification/README.md](docs/verification/README.md)).
`pnpm pr-check` is the fast answer on a branch, in about two to three minutes: it runs only what the
diff against `origin/main` touches and ends with `PR-CHECK: PASS` or `FAIL`; it is focused and never replaces the gate.

Before claiming a server or conversation change works, follow
[`docs/verification/README.md`](docs/verification/README.md). Always launch an
isolated fixture; never verify mutations against the user's live app or data.

The later.dog Dev app ([`docs/laterdog/dev-app.md`](docs/laterdog/dev-app.md)) runs this
checkout, and its dogs may be editing the app they are running in. A file saved under `src/`
changes the person's window within a second, so keep every save working and commit working
steps. `server/` and `electron/` changes wait for later.dog Dev → Restart later.dog Dev; ask
the person to choose it rather than quitting or restarting the app yourself, which ends your turn.

More specific `AGENTS.md` files override this note within their directories.
