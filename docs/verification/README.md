# Verifying later.dog

The [hosted checks audit](hosted-checks-audit-2026-11-25.md) records how much time each check took. The [desktop launch timeline](launch-timeline-2026-11-25.md) tracks startup through the first usable message box.

Before any merge to `main`, run `pnpm gate` on the branch with `main` merged in and paste its verdict; see `scripts/merge-gate.mjs` for the steps and `LATERDOG_GATE_WRAP` to queue them. `deploy/laterdog/home`, `deploy/laterdog/computers` and `deploy/laterdog/cloudflare` (the supervisor) are outside the pnpm workspace, so set each up once with `pnpm install --ignore-workspace --frozen-lockfile` inside it; a plain `pnpm install` there does nothing. Each Worker package's `<name> types` step runs that package's own `check` script (`wrangler types`, then `tsc`), so a type error in a Worker fails the gate, and `pnpm pr-check` runs the same check for every Worker package the branch touches.

The home tests include the four native tools the home image ships: the Rust crates `deploy/laterdog/home-restore`, `home-save` and `work-folder-tool`, and the Go module `deploy/laterdog/work-folder-mount`. Next to the `edge` step (the vitest suite in `deploy/laterdog/home`, which builds the restore and save engines), the `edge native` step (`scripts/native-tests.mjs`) checks that `rustc` and `go` are exactly the versions the image builds with, runs `cargo test --locked` in each crate and `go test -count=1 -v ./...` in the module, builds the folder tool with `cargo build --release --locked`, and runs `server/laterdog/folder-tool-parity.test.ts` and `server/laterdog/engine-folder-sync.native.test.ts` against that binary. `--only edge` runs both steps. The step passes only when all three crates and the Go module ran tests with none failed or ignored, and both folder tool files ran with none skipped; its verdict line shows the counts. The one Go test it may leave out is `TestActualKernelMount`, which mounts a real FUSE file system: it runs where this run can mount FUSE (`/dev/fuse` plus `CAP_SYS_ADMIN`, or a setuid `fusermount` the bounding set allows), and otherwise the go count names it and why. Any other skip fails the step. The native tools build and test on Linux only, so on a Mac the step is not run and the verdict is `PASS WITH GAPS` with `test sets not run: edge native (needs Linux, this is macOS)`; on Linux without the toolchains it fails, or names the gap when `LATERDOG_GATE_UNAVAILABLE` names `edge native`.

The versions have one source each: `rust-toolchain.toml` in every crate and the `go` line of `go.mod`, which `scripts/native-toolchains.test.ts` holds equal to the `rust:` and `golang:` images in `deploy/laterdog/home/Dockerfile`. `node scripts/native-toolchains.mjs install [rust] [go]` installs exactly those versions under `$HOME` on Linux (Rust through the official `rustup-init` from static.rust-lang.org into `~/.rustup` and `~/.cargo`, Go from its official archive on go.dev/dl into `~/.local/go<version>`), after checking each download's SHA-256 against `scripts/native-toolchains.json`; a download that does not match installs nothing. Changing a version means changing the Dockerfile, the pins and, for Go, a checksum in that file together.

To keep the Mac free, run the same gate on the computers service instead: `pnpm gate --remote <branch>` (a pushed branch or a full commit id). It reads the branch head and `main` from GitHub, takes sixteen 4-processor, 12 GB task machines from the computers service's `gate` line (separate from the home's own task line, so dogs' tasks never wait behind it), clones the head on each, merges `main` in with a fixed author and date so every machine tests the same merge commit, and runs `scripts/merge-gate.mjs --only` with one suite part per machine and the shorter steps spread across them. The `edge` and `edge native` steps always share a machine; before the steps run, that machine installs `gcc` and `libc6-dev` for Rust's linker and the pinned Rust and Go with `scripts/native-toolchains.mjs` (log in `00-toolchains.log`; a failed install stops the part with exit 29). It streams each machine's step lines, then joins their results into one verdict printed the same way and exits with the same code: `PASS` only when every step ran and passed on one commit with no gaps; a machine that fails, stops answering or reports another commit makes the run `FAIL`. Interface tests run with `LATERDOG_UI_E2E=1`; `LATERDOG_GATE_NO_BROWSER=1` and `LATERDOG_GATE_UNAVAILABLE` pass through and name their gaps as on the Mac. The streamed log (`gate.log`), the combined `results.json` and `verdict.txt`, and each machine's logs and vitest JSON reports (`part-N/`) land in `LATERDOG_GATE_LOGS` or a temporary folder. `--machines <n>` uses fewer machines. Several remote runs can go at once. When it ends it writes a `gate` commit status on the head it ran, if that head already held `main` (`docs/laterdog/releases.md`). It needs `~/.laterdog/computers-key`; the machines are released when the run ends or is stopped with Ctrl-C, and a run whose Mac goes away loses its machines within about seven minutes.

For a fast answer on a branch, run `pnpm pr-check` (`scripts/pr-check.mjs`). In about two to three minutes it typechecks incrementally, lints the changed files, runs the no-comments and brand-links tests, and runs the vitest files the diff against `origin/main` touches: the changed tests, the tests that import a changed file or are named after it, then the closest tests related through imports until the `--budget` (90 seconds of recorded test time by default) is spent. It names every related test it left out, and every test set it could not run, and ends with `PR-CHECK: PASS`, `PASS WITH GAPS` or `FAIL` and the time it took. It is focused: it never qualifies a merge the way `pnpm gate` does. `--all` runs every related test, `--plan` prints the selection without running it, and `--no-fetch` skips fetching the base.

later.dog has one development control surface: `pnpm control:laterdog`. It is a
thin command-line adapter over `scripts/mcp-server.ts`, so verification uses
the same URL validation, task pinning, bounded transcripts, wait states, and
redaction as external MCP clients.

## Launch

Start a fixture in one terminal:

```sh
node --experimental-strip-types scripts/control-laterdog.ts launch
```

Run the foreground launcher directly rather than through `pnpm`; this ensures
it receives Ctrl-C and can stop its child before removing the temporary data.

It gives the child a temporary data directory and home, chooses a free
harness/webhook port pair, installs only the repository's fake engine, prints
the URL, PID, data directory, and persistent log path, then stays attached to
that exact child. The parent shell and the user's later.dog data are
untouched. Only `FAKE_CLAUDE_*` variables cross from the launcher's
environment into that child (plus `LATERDOG_TEST_STATIC_DIR`, which becomes the
server's static folder when it holds a built `index.html`), so a recipe can script the fake engine's mode,
replies and tool calls without writing a wrapper CLI. Live calls add one
exception: `LATERDOG_OPENAI_LIVE_URL` crosses when it is a loopback
`http://127.0.0.1:PORT` (the fake GPT-Live that
`node --experimental-strip-types server/testing/fake-openai-live.ts` prints),
and `LATERDOG_OPENAI_LIVE_KEY` crosses only with it, so that key can only ever
reach the fake.

Pass the printed URL explicitly from a second terminal:

```sh
pnpm control:laterdog doctor --url http://127.0.0.1:PORT
```

Mutating commands refuse silent port discovery. This prevents a verification
recipe from sending messages to the user's running app by accident.

## Drive

Use only mapped, tested commands:

- [Chat turns](chat-turns.md)
- [Conversation context compaction](context-compaction.md)
- [Short turns: waiting, reading and helper turns](short-turns.md)
- [What fills a chat's context window](context-breakdown.md)
- [Work summaries and engine hooks](digests.md)
- [Native activity and durable work receipts](native-activity.md)
- [OpenAI-compatible structured tools](openai-tools.md)
- [Per-bot tool selection and local-model checks](tool-selection.md)
- [Bot setup, model scope, and file continuity](bot-continuity.md)
- [Helper working folders and guest conversations](helper-folders-2026-11-25.md)
- [The main dog](main-dog.md)
- [Profile proposal and credential-card lifecycle](proposal-cards.md)
- [Desktop progress and teammate names](desktop-polish.md)
- [Full Access without duplicate approvals](full-access.md)
- [Exact command allowlist UI and saved rules](command-allowlist.md)
- [Peer approval denial, expiry, and cancellation](peer-approvals.md)
- [Waiting for an occupied desktop](computer-wait.md)
- [A tidy cloud computer: one tab, closed at turn end, a cap, a lean machine](tidy-computers.md)
- [Chat UI, driven headlessly](chat-ui.md)
- [Desktop performance, measured against a fixture](desktop-performance.md)
- [Desktop work panels in narrow windows](desktop-work-panel-fit-2026-11-25.md)
- [Composer controls at enlarged text](desktop-composer-bounds-2026-11-25.md)
- [Conversation End shortcut scope](desktop-end-key-2026-11-25.md)
- [Desktop pasted text files](desktop-pasted-text-2026-11-25.md)
- [Login-shell PATH probe lifecycle](login-shell-path-lifecycle-2026-11-25.md)
- [Welcome flow](onboarding.md)
- [Channels](channels.md)
- [In-chat team coordination](room-coordination.md)
- [Engines and Doctor](engines.md)
- [Claude coordination and turn-scoped tools](claude-tool-lifecycle.md)
- [Codex bot instructions](codex-instructions.md)
- [Harness tuning and what dogs are told](harness-and-instructions.md)
- [A dog's plan, kept per chat](dog-plan.md)
- [A chat never shows idle while something runs for it](work-state-truth.md)
- [Codex browser routing and native search](codex-browser-routing.md)
- [Codex helper event isolation](codex-helpers.md)
- [Native Codex engine relay](codex-engine-relay.md)
- [Team backups](team-backups.md)
- [Sharing one dog](team-sharing.md)
- [Sections](sections.md)
- [Full workspace backups](workspace-backups.md)
- [Fleet: many workspaces on one server](fleet.md)
- [Workspaces screen and the fleet agent](workspaces.md)
- [Shared-workspace trust: loopback, card answerers, decision log](shared-workspace-trust.md)
- [Shared-workspace governance: bot visibility and admin activity](shared-workspace-governance.md)
- [Usage ledger](usage-ledger.md)
- [Account allowance, credits and context reporting, November 10](account-usage-2026-11-10.md)
- [Account choice: the account on screen is the one in use, November 12](account-choice.md)
- [Compiled supervisor bundle](supervisor-bundle.md)
- [Supervisor rollout and dog resume, November 9](dog-resume-2026-11-09.md)
- [Execution advice under concurrent work](execution-advisor-scale.md)
- [Bounded built-in tool results](tool-results.md)
- [Memory: recall, upkeep and the tidy-up](memory-layer.md)
- [Spend cap and sell prices](spend-cap.md)
- [Stability sweep: sends, approvals, updates, errors and a full disk](stability-sweep.md)
- [Cloud computer start budget for dog turns](cloud-start-budget-2026-11-09.md)
- [Source checkpoints from failed cloud implementations](failed-cloud-checkpoint-2026-11-09.md)
- [Fresh scratch directories for isolated checks and publishing](fresh-scratch-guidance-2026-11-09.md)
- [Generated transfer exclusions and remote package PATH](generated-transfer-path-2026-11-09.md)
- [run_on_computer waits out a cloud computer's boot](heavy-command-start-2026-11-09.md)
- [Idle generated build output: .open-next and .wrangler/tmp (2026-11-09)](home-cache-cleanup-2026-11-09.md)
- [What uses a home's disk (2026-11-13)](disk-breakdown.md)
- [Home upkeep: what a home cleans up by itself, and what a real home must show first](home-upkeep.md)
- [Job write scopes: trailing `/**` as a directory prefix](job-scope-prefixes-2026-11-09.md)
- [Remote Claude account handoff](remote-account-handoff-2026-11-09.md)
- [Saved repository environments, 2026-11-09](saved-environments-2026-11-09.md)
- [Engine session archive, 2026-11-09](session-archive-2026-11-09.md)
- [Session archive production release, 2026-11-09](session-archive-release-2026-11-09.md)
- [Archive untracked engine sessions (2026-11-10)](session-archive-untracked-2026-11-10.md)
- [Stored conversation folders and recovery (2026-11-25)](stored-work-folders-2026-11-25.md)
- [Conversation stall repair, November 9](stall-recovery-2026-11-09.md)
- [Home save: database copy headroom and scratch cleanup (2026-11-10)](sync-snapshot-headroom-2026-11-10.md)
- [Home reliability release, November 10](home-reliability-release-2026-11-10.md)
- [Dog tapbacks, November 10](tapbacks-2026-11-10.md)
- [Phone chat performance, November 10](phone-chat-performance-2026-11-10.md)
- [Workspace coverage, November 12](workspace-coverage-2026-11-12.md)
- [Shared dictation language, November 10](dictation-language-2026-11-10.md)
- [Google connector](google-connector.md)
- [Pinned account routing, November 10](pinned-account-routing-2026-11-10.md)
- [One model's limit and the real account limit, November 14](account-limits-2026-11-14.md)
- [Rust, measured seam by seam, November 10](rust-seams.md)
- [Decision and extraction model evaluation, November 10](decision-eval.md)
- [Messages held while the home wakes, November 11](queue-held-sends.md)
- [Which devices the edge trusts for a sleeping home, November 11](edge-trust.md)
- [Stall watch: no dog goes quiet without a reason, November 12](stall-watch.md)
- [A failed turn in plain words, November 13](plain-failures.md)
- [A device sign-in waits for the person, November 20](device-sign-in-waits.md)
- [A turn stuck on the same answer ends, November 20](same-answer-ends-turn.md)
- [An edit forks the engine's own session, November 20](rewind-native-fork.md)
- [Workspace release, November 13: what went live, how it was checked, how to undo it](workspace-release-2026-11-13.md)

`control-laterdog ui` ([Chat UI, driven headlessly](chat-ui.md)) drives the real
renderer in a headless Chrome by accessible name, so composer sends, transcript
rows, tool chips and server feature flags are provable from the command line.
Other renderer-only behavior—Settings, sidebar drag-and-drop, the VM rows and
updater UI—is still not proven by the harness. Use
the relevant Electron/package smoke test and state that limitation. Add a map
entry only after the shared control surface can really drive it.

The [MCP sign-in fixture](mcp-sign-in.md) checks remote sign-in, callback URL
paste-back, MCP tools and logout cancellation through the real settings panel
and a synthetic OAuth provider in a disposable workspace.

The [Whop fixture](whop.md) checks that Whop sits in Apps like any other app,
then its setup, cancellation, denied consent, discovery failures, reconnect and
disconnect using that same registry and a synthetic provider, without accessing
a real Whop account.

The [Connected Apps OAuth fixture](connected-apps-oauth.md) checks blocked-popup
recovery, safe authorization links and abandoned-account retries through real
renderer components and isolated HTTP routes.

The [loading screen and tray smoke](startup-tray.md) checks the startup close
button, hidden handoff, tray restore, and Quit in a disposable Electron profile.

The [optional organization connection notes](organization-settings.md) cover
the desktop client, its native entry link and policy tests; there is no
Organization page.

The [personal Cloud account notes](cloud-account.md) cover the desktop Cloud
client's contract and node tests. [Desktop sign-in](desktop-signin.md) covers
signing in on the Mac with an email and a code while preserving the selected
workspace, plus deliberate Cloud connection and backup-copy actions.

The [embedded server recovery smoke](desktop-server-recovery.md) crashes real
Electron-owned fixture servers, verifies bounded recovery and private access,
and proves quit cancels recovery without replaying an interrupted fixture turn.

The [VPS recovery fixtures](vps-recovery.md) reproduce preview/startup contention
and Docker-over-SSH timeout cleanup without contacting a real server.

The [local computer launch regression](local-computer-launch.md) starts the
host CUA gate through real Electron in a disposable home, without opening the
desktop app or controlling the user's computer.

The [remote desktop viewer fixture](desktop-viewer.md) checks the bundled
noVNC page, authenticated WebSocket proxy, desktop input, reconnect and logout
against an isolated server, synthetic desktop and VPS SSH forward.

The [bot settings fixture](bot-settings.md) checks profile saves, standing
instructions, history restore, skill/memory refresh, and stale-response isolation.

The [hosted Slack management fixture](hosted-slack-management.md) checks the
Admin link route: hosted-only availability and the member-readable route
module.

The [rich tables fixture](rich-tables.md) checks Markdown tables and message-scoped
CSV/TSV previews, large-file virtualization, sorting, search, export and keyboard
interaction in a disposable workspace.

The [rich replies fixture](rich-replies.md) checks diagrams, charts, math, their
PNG and SVG copies, and place, product and weather cards in a persisted reply.

The [drafts fixture](drafts.md) checks draft cards in replies: their titles,
the changes between revisions, editing, copying and asking the dog to send.

The [link previews fixture](link-previews.md) checks the cards under a reply for
the pages it links, and that pictures and code get none.

The [vault fixture](vault.md) checks saved logins: Settings, a Secure Form filled
from the vault, a dog that may use a login without asking, and the lookalike
warning. `LATERDOG_TEST_VAULT_KEY` crosses into the child so a fixture without a
Cloud home can open a vault.

The [people invitation fixture](people.md) checks hosted workspace sign-in,
roles and device revocation through the real HTTP API with a stubbed email
service, and the `laterdog access` command. The app has no People page.

The [sidebar fixture](sidebar.md) checks Hide from sidebar, Show in sidebar and
the delete confirmation against two disposable bots, and lists the sidebar's
layout checks (pins, sections, search, More unreads, footer, shortcuts).

The [app links check](app-links.md) opens dog, chat and Settings links in the
source Dev desktop, cold and warm, including Not found and ignored links.

The [mobile generated-image checks](mobile-generated-images.md) cover native image
attachments and message-scoped download authorization using isolated fixtures.

The [guarded external messages fixture](guarded-messages.md) checks atomic
branch and approval preconditions, retry receipts, and refusal to queue or
steer messages from external interfaces. It also verifies bounded request
lineage snapshots, teammate continuations and exact-execution Stop without
interrupting a newer request.

The [right-to-left fixture](bidi.md) checks per-block direction in bot replies
and per-line direction in sent turns, with code pinned left-to-right.

The [routines fixture](routines.md) checks confirmed proposals, manual and
scheduled runs in the dog's one conversation, and the routine rows in dog
settings using the real renderer and an isolated fake-engine server.

The [interval restrictions recipe](interval-restrictions.md) checks weekday and
time-window limits on scheduled routines in that same disposable fixture.

The [server settings recipe](server-settings.md) checks browser provider sign-in
with an offline CLI and custom-domain validation without touching live accounts.

The [engine setup preview](engines-ui.md) checks the welcome flow and the AI
accounts list with sample statuses, including a refused sign-out.

The [Claude account recipe](claude-account.md) checks sign-out, cancellation and
retry against an offline Claude CLI confined to a disposable home.

The [provider recovery recipe](provider-recovery.md) verifies real Grok image
transport and Claude authentication against loopback APIs, plus private
approval grants for Claude, Codex and Grok through Electron's server channel.

The [automatic recovery fixture](automatic-recovery.md) checks opt-in, one-shot
backup model dispatch after proven pre-prompt ACP failures, preserving the
conversation, approval level and Stop/new-message precedence.

The [skill approval lifecycle recipe](skill-approval-lifecycle.md) checks a
trick a dog learns for itself, its Undo in two isolated app windows, proposing
the same name again and sending again without deleting the bot.

The [Codex account recipe](codex-account.md) checks account switching against an
offline Codex CLI whose identity is synthetic and whose credential directory is empty.

The [ChatGPT plan recipe](chatgpt-plan.md) checks the separate official OAuth
flow, credential rotation, account ownership, and native Responses routing.

The [mention fixture](mentions.md) checks candidate selection, composer highlighting,
sent mentions, multiline scrolling and responsive wrapping in real chat views.

The [account recovery recipe](recovery-2026-11-08.md) covers isolated account handoff checks.

The [optional execution advisor](execution-advisor.md) checks read-only advice,
private history, selected versus executing models, ledger evidence and expired
capabilities in an isolated fake-engine server.

## Installed app

A release is checked the way a new user meets it, never by opening it over this
Mac's own later.dog:

```sh
scripts/sealed-installed-app.sh v0.3.17
```

It downloads the release, checks the zip against `SHA256SUMS.txt` and the
updater's `latest-mac.yml`, checks the signature, notarization and Gatekeeper's
verdict, then starts the app with a temporary home; drive it through the
printed devtools port. Setting `HOME` alone is not enough on macOS: the app
finds its data folders through Foundation, which ignores `HOME`, so a plain
`HOME=… later.dog` opens the person's real dogs and sign-ins. The script sets
`CFFIXED_USER_HOME` as well and runs the app in a sandbox that cannot reach the
real later.dog data at all. The copy inherits this Mac's Accessibility and
Screen Recording grants, so its dogs never get a task on "this Mac". Ctrl-C ends
the free trial it holds, stops it and removes its temporary folder.

A build made on this Mac goes through the same sealed start:

```sh
scripts/sealed-installed-app.sh --local release/mac-arm64/later.dog.app
```

It skips the download, the checksums, the signature and notarization, which a
local build does not have, and keeps everything else: the temporary home, the
sandbox, the port 8799 check, the sealed profile check and Launch Services
cleanup. It runs a copy, so the build is left as it was.
`LATERDOG_SEALED_PARENT` puts the temporary folder somewhere other than `/tmp`,
on the same disk as the build. `scripts/sealed-installed-app.test.ts` proves the
sandbox, the sealed home and the 8799 check with a stand-in app.

An update in place is checked from the release before:

```sh
scripts/sealed-update-check.sh v0.3.21
```

The older copy stages the newest release by itself; the script quits it without
"Restart to update", so macOS installs the update and relaunches nothing, then
reopens the updated copy on the same temporary home and checks its data files.
Never click "Restart to update" in a copy: the relaunch comes from Launch
Services, outside the temporary home, onto the real data. This script runs
without the sandbox profile, which blocks the installer's launchd job, and
reports any file that changed in the real later.dog folders.

## Evidence

Before reproducing a problem a person met on their own home, read what the home
already recorded: [diagnostics](../laterdog/diagnostics.md) says where each kind
of problem is written down and how `pnpm diagnostics` reads it.

The [persistence responsiveness benchmark](persistence-performance.md) measures
synthetic message/log bursts and history scans, with isolated chat, visibility
and packaged-worker checks. It is not a production capacity qualification.

The [backup responsiveness benchmark](backup-responsiveness.md) compares in-process
and worker exports using synthetic data, with isolated backup workflow checks.

The [Japanese desktop font recipe](japanese-desktop.md) checks real Firefox and
XFCE glyph rendering in disposable managed desktops, including fresh recreation.

The [Podman Firefox sandbox recipe](podman-firefox.md) checks the capability set a
managed desktop keeps so Firefox can start, with before/after acceptance evidence.

The [Hetzner launch record](hetzner-launch-2026-09-07.md) is a dated self-hosting
run on a disposable VPS: what passed, what was corrected, and what it does not prove.
The [installed release record](installed-release-2026-10-12.md) does the same for the
macOS builds people download, run sealed with `scripts/sealed-installed-app.sh`; the
[0.3.28 record](installed-release-2026-10-14.md) adds voice and the in-place update.

The [archive fixture record](cloud-archive-2026-11-08.md) and
[archive production record](log-archive-2026-11-08.md) distinguish restoration
proof from cumulative uploads and free-disk readings. The
[cloud setup release](cloud-scaling-2026-11-08.md) records package reuse and its
engine-placement limits. The [consolidation release](consolidation-release-2026-11-08.md)
joins native work, optional advice, phone publication and production monitoring. The
[next engine-scaling record](engine-scaling-2026-11-08.md) separates native Codex
hook qualification and baseline-fixture triage from unfinished engine relocation.

Keep the JSON from `wait` and `messages`, the exact command sequence, and the
fixture's printed log path. Evidence must show both the action and the resulting
state. A green unit test alone does not prove a user workflow.

## Cleanup

Interrupt the `launch` process with Ctrl-C. It stops the exact child it owns and
removes only its temporary data directory. The server log remains at the
printed path. Never kill processes by name and never delete a broad temp root.

The [Mac dog-report check](mac-dog-reports-2026-11-25.md) records conversation
authority, the failing command regression and retained human boundaries.

- [Hosted check audit](hosted-checks-audit-2026-11-25.md)
- [Launch timeline](launch-timeline-2026-11-25.md)
