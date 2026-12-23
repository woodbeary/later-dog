# Cloud computers for dogs

A dog that keeps working after the laptop closes needs a computer that is not the laptop. This page sets out the design
for a per-dog cloud computer on the operator's own Cloudflare account. Since 0.3.6 the app offers a free 30-minute trial
on later.dog's own service (`cloud.later.dog`); running them on your own account takes the deploy in
[deploy/laterdog/computers](../../deploy/laterdog/computers/README.md). Facts about Cloudflare are from Cloudflare's Containers and
Sandbox documentation, read 2026-10-06; its scheduling-policy, snapshot and limits pages were read 2026-10-08. The design
below is direction b of the roadmap. A prototype service, a one-command deploy and measured timings are in
[deploy/laterdog/computers](../../deploy/laterdog/computers/README.md).

Two ideas shape it. State lives off the machine, so a machine can be thrown away and rebuilt; later.dog's supervisor
already does this with R2. And the machine sleeps when idle and wakes on demand, which keeps a per-dog computer
affordable.

## Design: a dog's computer on Cloudflare

One Durable Object and one container per dog that asks for a cloud computer, on the operator's own Cloudflare account,
built from the same pieces the supervisor already proved.

- **Image:** Debian with Xvfb + a small window manager, Chromium, the Cua driver the VPS computer already pins
  (`server/container-computer.ts`), and noVNC for the live view.
- **Scheduling:** the Containers `durable_object` scheduling policy (public beta). Each dog's Durable Object starts its own
  container and picks the image and instance size when it does; the policy needs the Durable Object to use SQLite storage.
- **Control:** a Worker in front of each dog's Durable Object, the way `deploy/laterdog/cloudflare` fronts the supervisor:
  bearer-checked HTTPS for exec / screenshot / input, and a
  WebSocket proxied straight to noVNC for **Dog's computer → Computer**, so the person can watch and take over.
- **Sleep and wake:** after an idle window with no command and no viewer, the dog's object snapshots the container's
  filesystem and stops it; the next tool call starts it again from that snapshot (a cold start is tens of seconds, so the
  panel shows "Waking up…" instead of an error).
- **State:** filesystem snapshots (`snapshotContainer()`, passed back to `start()`). Browser profiles, and so the sites a
  dog is signed in to, survive with the files. Limits Cloudflare states: a snapshot keeps files, not memory or running
  programs, so the desktop session starts fresh on wake; it restores only onto the image it was taken from, so an image
  update has to carry a dog's files across another way; it is kept 30 days from creation or the last restore; it is at
  most 20 GB.
- **Credentials:** never in the image. Sign-ins happen in the dog's own browser on that machine: the person fills a
  Secure Form that later.dog types into the page (below), or takes over the noVNC view for anything a form cannot do;
  API keys a dog needs are injected by the Worker on egress, as Cloudflare's outbound handlers allow, so the container
  sees placeholders.
- **Cost:** billed by Cloudflare per active second of memory and CPU. A 1–2 vCPU dog computer awake two hours a day is a
  few dollars a month; asleep it uses no compute (what snapshot storage costs is not checked yet). The budget page
  (`docs/laterdog/cloudflare.md`) gets a row per dog.
- **Where it plugs in:** a new computer kind next to `vps` (server driver + `Where <dog> works` option), so
  approvals, the Computer panel and the "This PC — not ready" reasoning all apply unchanged.

## The free trial's one computer, and deleting a dog

The free trial includes one cloud computer (the service answers a second with `trial_one_computer`). A dog's computer is named for the dog and this installation, so a computer whose dog no longer exists is an orphan that would hold that one slot. Two things release it, only while the trial is the computers service in use (never on a paid plan or the person's own service, where orphans stay in Settings for the person to delete):

- deleting a dog deletes its computer as before, and then sweeps any other orphaned trial computer of this installation (`releaseDeletedDogsComputers` in `server/computers.ts`, called from `deleteBotWithLifecycle`);
- if the next dog's create is refused with `trial_one_computer`, the same sweep runs once and the create is retried, so a computer orphaned by an older deletion, a restore or a failed cleanup no longer blocks the next dog.

A computer with a dog (any current dog or team computer owner) is never touched, and with no owner list registered nothing is released. `server/computers.test.ts` proves the sweep against a fake service that enforces the one-computer limit.

## Sign-ins with a Secure Form

Added 2026-10-12. A dog on its cloud computer (`box`) that reaches a sign-in page asks with `request_secure_form`: a
title, the site's host (for example `icloud.com`) and one to six fields, each text, email, password or code. The chat
shows a small card; the person clicks **Open**, fills the fields and chooses **Continue**. The values go to `POST
/api/bots/:botId/secure-forms/:formId/submit` and stay in the server's memory only (`server/laterdog/secure-form.ts`).
They are never written to the chat store, logs, tool results or the prompt that wakes the dog. later.dog then wakes the
dog, which calls `fill_secure_field` once per field with that field's position on the screen, and the server types the
value with one shell command on the computer. The command types nothing unless:

- the active window is the web browser, not a terminal or another app;
- the browser's address, read through the address bar (ctrl+L, ctrl+C), is `https://` on the form's host or one of its
  subdomains, after dropping any user name, port and trailing dot, so `example.com.evil.test`, `example.com@evil.test`
  and `evil.test/?next=example.com` are refused (hosts many sites share, such as `github.io` or `co.uk`, are refused
  when the form is made);
- the point is inside the window and below its top 100 px, so the click cannot land in the address bar;
- the same window still has focus after the click.

It then looks at what is at the point, through the browser's DevTools port on the computer
(`server/laterdog/secure-field-page.ts`):

- In a box it pastes the value through the clipboard, clears the clipboard, and reads the box back. Card number and
  security code boxes are turned to dots.
- In a drop-down list it chooses the matching entry and checks that the list kept it. Months, two or four digit years,
  US states and card types are matched in the ways pages usually write them.

Enter is pressed only when the dog asks and the value was seen to land. A field counts as typed only then; otherwise the
tool result says what happened. A field can be tried at most three times, landed or not. The values are wiped two
minutes after the last field is typed, ten minutes after they are sent, when a newer form replaces the card, or when
later.dog restarts (a card still waiting then shows **Not filled**). The dog's tool results say whether a field was
typed and, if not, why; they never include the value or the computer's output.

Limits, as of 2026-10-12:

- **Tested on fakes only.** The command has run only against fake `xdotool`, `xclip` and `xprop`
  (`server/laterdog/secure-form.test.ts`), including shell-injection and look-alike-host cases, and with a headless
  browser behind those fakes for the boxes, lists and payment frames (`scripts/browser-steps/secure-fill.test.ts`). It
  has not run on a live cloud computer, so the address-bar copy, clipboard clearing, `mousemove --sync`, window geometry
  under xfwm4 and closing an open list with Escape are unconfirmed there. Fixture success does not qualify a live
  computer.
- **Checking needs the DevTools port.** A computer whose browser does not offer it, or a box that cannot be read back,
  gets the paste but no Enter, and the field is not marked as typed.
- **A hostile page can fool the address check.** The address is read through keys a page can intercept, so a page built
  to fool the check can hand back a fake address. The check stops wrong tabs, wrong sites and look-alike hosts, not a
  page that attacks it. Reading the address from the browser itself needs a DevTools connection on the computer, which
  needs a computers redeploy (not done).
- **The dog's own computer holds the value briefly.** It is in the clipboard, and base64-encoded in a shell's command
  line, for a second or two. A dog running commands on its computer to watch for it could capture it; later.dog itself
  never hands it to the dog.
- **Typed text stays on the page.** Email, username and code fields show what was typed, so screenshots show them;
  password fields are masked by the page, and card number and security code boxes are turned to dots once checked.
- **Main browser window only.** Popups, app windows and pages without an address bar are refused, and the dog falls back
  to `request_takeover`.
- **Desktop only.** The phone shows the card with "Open this chat on the host computer to fill this in." A live call
  says the form is waiting on screen and never asks for the values aloud.
- **Older computers.** A computer without `xclip` or `xprop` refuses to type.
- **Internationalised hosts.** A host written in Unicode may not match the address bar's form of it; the fill is
  refused.

## Order of work

1. A single-dog prototype: image, Worker + Durable Object, exec/screenshot/input, noVNC view, sleep and wake from
   snapshots. In progress since 2026-10-08.
2. The computer kind in the app, with approvals and the Computer panel, behind a setting.
3. Many dogs: one Durable Object per dog id, a per-dog budget line, and an idle reaper.
4. Later: the coordinator dog itself moves into the cloud (roadmap item 2), so routines and packs keep working with every
   Mac closed, on infrastructure the operator owns.

This keeps the desktop light — the heavy machines live in the cloud only while a dog is using them.

## Heavy commands from a Cloud home

Every dog on a Cloud home shares one machine, so one dog's install, build or browser test can use up the memory and
disk the others need. A dog sends that kind of command to its own cloud computer with `run_on_computer`
(`server/laterdog/computer-runs.ts`, route `POST /api/internal/computer-run`):

- later.dog copies the folder to `~/runs/<folder hash>` on the computer as a gzipped tar in 12 MiB parts (the files
  API takes 16 MiB). It never sends `node_modules`, package caches or other build output, and after the first run it
  sends only the files that changed and removes the ones deleted here. Installed packages stay on the computer.
- The command runs detached (`setsid nohup`) with pnpm on the path, so it outlives the call that started it. One call
  waits up to 4 minutes; after that the dog gets a run id and calls again to keep waiting. On a full-allowance computer, a detached job continues until it exits or you stop it. Other computers retain the two-hour job limit.
- By default, newly created and changed files come back when the command ends, up to 512 MiB. Build output stays on
  the computer. A file changed at home during the run is kept, and the dog is told which.
- For checks and scratch work, set `outputs: "remote"` when starting the command. The run leaves its files on the
  computer and returns the exit code and the end of the output. Later commands for the same folder can reuse those
  files while that computer retains them. A retry with the same `run_id` reads the saved result after the home has
  recorded completion, even if the computer is asleep. The receipt records the exit code and output tail. Files
  follow the computer's existing storage lifetime, so bring home or publish any result you need to keep.
- After a call the computer stays awake, so the next call reuses it without another boot. The computers service puts
  it to sleep under its own idle policy (10 idle minutes, at most 8 awake hours; trials 5 minutes), which counts every
  command, file transfer and open viewer as activity. later.dog does not put it to sleep itself (changed 2026-11-10).

`scripts/verify-computer-runs.ts` proves it against a real computer: it creates a throwaway one, sends a 30 MB project,
runs `pnpm install && pnpm build && pnpm test`, checks only the report came back, checks the second run sends one
file, checks a 2.5-minute command finishes after the call that started it returns, and deletes the computer.

### Reusing a project's packages, and the shell guard (2026-11-08)

- **Setup reuse.** When `run_on_computer` copies a folder the computer has not seen before (for example a new session's
  copy of the same project), and its lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`,
  `bun.lockb` or `npm-shrinkwrap.json`) matches a copy whose last command succeeded with a `node_modules`, later.dog copies
  that `node_modules` into the new folder before the command runs, and says so in the result. The record is
  `~/runs/.setup/<lockfile hash>` on the dog's own computer and is updated only after a command exits 0. A different
  lockfile never reuses packages. `server/laterdog/computer-runs.test.ts` proves reuse across two copies and no reuse
  after a lockfile change or a failed run.
- **Engine placement (chosen dogs, Claude).** A dog listed in `<data>/remote-engines.json` runs its Claude engine on
  its own cloud computer through `server/laterdog/engine-relay.ts`, over the computer's `process` stream. Paths,
  account, model, effort and the native session are mirrored. MCP servers and hooks stay on the home, and files come
  back before each result. The engine runs on the home only when the remote launch surely never started.
- **Shell guard (Claude and Codex engines).** On a Cloud home with cloud computers set up, a Claude engine's shell commands pass a
  `PreToolUse` hook first. An install, build, typecheck, full test script, container build or media command
  (`server/laterdog/heavy-commands.ts`) is refused once per chat with the reason to use `run_on_computer`; running the
  same command again within 30 minutes goes ahead, so a dog is never stuck when its cloud computer is unavailable.
  Quick commands, version checks and single test files are not touched. Codex engines get the same rule through a
  root-managed native `PreToolUse` hook (`deploy/laterdog/home/codex-requirements.toml`, installed as
  `/etc/codex/requirements.toml`), which runs even under Full access; the driver gives each guarded turn its own hook
  token file (`server/laterdog/codex-shell-guard.ts`).

### Saved repository environments (2026-11-09)

A dog's first computer for a repository no longer has to clone and install from nothing. The computers Worker keeps one
saved environment per repository and builds it once:

- **Keyed** by repository, setup-script hash and image (`env_<hash>` in the registry's `environments` table). The
  default script clones the repository into `/home/dog/repos/<owner>/<name>` and installs with the lockfile's package
  manager; a custom script is set with `POST /v1/environments`.
- **Built** on a fresh computer from the image, at most once per key, with a 5-minute budget. Longer is not cached and
  is reported as `uncached`. The result is a Cloudflare snapshot handle; the builder computer is then removed.
- **Used** when a computer with no snapshot of its own is created or woken with `repository`. `run_on_computer` passes
  the GitHub `owner/name` of the folder's `origin`, so a dog's new computer starts with the repository and its
  packages in place. The environment records its lockfile in `~/runs/.setup`, the same record the setup reuse above
  reads, so a session folder with the same lockfile copies those packages instead of installing.
- **Maintained** after every start: `git fetch`, a fast-forward of a clean branch, and an install only when the
  lockfile changed.
- **Rebuilt** after seven days (still used while it rebuilds), after a script or image change (a new key), and never
  used within three days of Cloudflare's 30-day snapshot expiry, which each restore resets. A failed build is retried
  after an hour.

Snapshots keep files, not processes, so nothing started by the setup script is running on a restored computer. Not in
this change: private repositories (the build clones over anonymous HTTPS; a clone credential would have to be injected
by the Worker on egress, not written into the snapshot), and an R2 mount for caches shared across computers.
