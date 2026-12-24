# later.dog Maintainer Handoff (Fable 5.2)

This document is the authoritative maintainer handoff for [github.com/woodbeary/later-dog](https://github.com/woodbeary/later-dog). It records the verified repository and production baseline, the live credit and unit-economics reality, the non-negotiable operational guardrails, the exact build and verification commands, and the ordered execution backlog from current `main` through commercial launch.

---

## 1. Operator Launch Block and Maintainer Contract

Paste the block below into a new maintainer session, for example after switching accounts. It is
written for Claude Sonnet 5.6 with Ultracode. Effort `max` spends usage fast, so `xhigh` is
usually enough outside the hardest design work.

```text
You are taking over later.dog work that is mid-flight. You are its owner and long-term
maintainer, and its design is up to you.

<start>
1. Read AGENTS.md, then docs/laterdog/fable-5-2-handoff.md in ~/code/dog at origin/main: section
   2.0 says where the work stands, section 3 the guardrails, section 4 the lanes. If origin/main
   has no section 2.0, read it from branch claude/handoff-state.
2. Run the freshness check in section 2.2 and reconcile it with 2.0 before changing anything.
   Other sessions may have worked since it was written.
3. Say in a sentence or two what you will do first, then do it.
</start>

<work>
Continue the next steps in section 2.0 in order, and keep going while there is work left. The
user has said to fix anything else worth fixing too, without asking first. Before you call a
lane done, run its tests, the full remote merge gate (scripts/train.mjs) and a live check, and
show the result lines verbatim.
Finish the whole task before you reply. If a detail is unclear, choose the most sensible option,
keep going, and say what you chose. Only stop to ask before a step that is risky or hard to undo
and that the user hasn't approved.
Before you start, tell the user in a sentence or two what you plan to do. While you work, give a
short update alongside your next tool call whenever you start a major new part of the work,
change your plan, or launch something slow.
When you report, mention every change you made and anything that failed, that you assumed, or
that you did not read or test. Only state as fact what your tool results show. Leave out routine
steps.
</work>

<limits>
This Mac has 8 GB of memory: run at most one agent that edits and runs tests at a time;
read-only agents may run beside it. Check the phone app on Revyl's cloud iPhones, never a local
simulator or Xcode.
Usage limits cut sessions off. After each change that lands, deploys or publishes, record it in
section 2.0 or a memory note before the next step, and keep unfinished work committed on its
branch. When the user says usage is low: stop agent jobs, commit work in progress, update
section 2.0, and give them this block again.
Never cut a running turn on the user's Cloud home. Never type secrets or click consent screens.
Never change pricing or publish the site without their sign-off. Test on test accounts and test
homes only.
</limits>
```

### Effort Calibration

Match reasoning effort to the risk and structural depth of the lane:

- **High or maximum effort:** Lanes A, C, D, E, F, and G — live rollout verification and stateful dog promotion, out-of-model computer-use safety controls, shared Durable Object SQLite code graphs, accessibility-tree capture and local Mac memory MCP, cost-tiered model routing with closed-loop specialization, automated red-teaming, and reproducible benchmark suites. Use [architect/SKILL.md](../../.agents/skills/architect/SKILL.md) before changing cross-module ownership, and [benchmark-checklist/SKILL.md](../../.agents/skills/benchmark-checklist/SKILL.md) before reporting any measured latency, token, or cost delta.
- **Standard effort:** Narrow UI updates, copy/i18n updates, and straightforward post-approval configuration changes in Lane B (presentation layer) and Lane H (approved config flips).

### Engineering Ownership vs. Operational Boundaries

You have full authority over code structure, module decomposition, types, tests, and refactors that keep the repository coherent over the long term. Where a structural fix prevents an entire class of failures, prefer it over a localized patch. The only hard constraints on your autonomy are the operational safety boundaries in Section 3 (protecting the running Dev app, active Cloud home turns, user data, secrets, and unapproved live pricing changes).

---

## 2. Authoritative Ground Truth Snapshot (Proven vs. Remaining)

### 2.0 Where the work stands (24 December, about 5:45 AM Pacific; `origin/main` at `7fd9cfe46`, plus the pull request that carries this section)

Update this section after anything lands, deploys or publishes.

**Landed 23 and 24 December**

- #632, #633, #665, #667, #669 to #681, #683 to #701 and #703: page and screen tools, exact Mac approvals, the
  click guard, a desktop app reader, a code map, a task table, safe mode, routine checks, quiet
  wakes, a private screen memory on the Mac, "Specialize this dog", skill suggestions, offline
  evals, Claude Opus 5.6 and Sonnet 5.6, and the Codex limit reset.
- With Auto-review off, an owner dog that is not on Full access waits on a card when its engine
  asks to leave the sandbox, and work a webhook started keeps the engine's reviewer.
  `docs/approval-levels.md` lists what these cards do not cover, Codex commands and file changes on
  a Cloud home among them.
- #702: follow-ups to the click guard. #704: the eval tracks take feature switches, score two arms
  on one commit, and ship two Kaggle tasks in `evals/kaggle/`. #704's description holds the
  baseline scorecard.
- #706: a stopped or failed Codex summary publishes no checkpoint from a cloud computer, and the
  desktop reader proof covers a dialog over a window.
- #707: the Kaggle completion task counts a report it cannot read as a failed case instead of
  losing the run.
- #709: a Cloud home that is refused its message queue now waits longer between tries, up to 10
  minutes. It asked again every tenth of a second, so `test-prove1` (the test Worker has no queue)
  sent about 900 requests a minute to itself. That was not what kept the home awake: 48 minutes
  after the fix it was still awake, with its dogs idle and no routine holding it. The cause is not
  found.
- Phone (`later-dog-phone`): #367 to #369, #371, #374 and #375.

**Live on 24 December**

- The person's Cloud home runs `rel-7fd9cfe462e1` (main `7fd9cfe46`) and the test home
  `test-prove1` runs `rel-a97c44c52010`, the same code. Both offer `claude-opus-5-6` and
  `claude-sonnet-5-6`. The release health checks, over the 10 minutes after each switch, passed 6
  of 6 on both. Over 24 hours (read 5:20 AM) the person's home failed 2 of 8 checks: Grok is signed
  out, and the server had 22 holds of 1 s or more, none while a turn started, longest 3 s (limit:
  fewer than 20 a day). The journal does not say what held it.
- Mac desktop 0.3.53 is published and marked latest. It was built from `2140926fa`, so #702 and
  #706 are not in it. The person's own Mac had not updated yet (0.3.50), so the menu bar item and
  Ctrl and Command letters are not on it.
- The phone's beta channel serves update group `44964461`, published from phone main `fd65e70cf`
  (phone main has only tooling on top of it). The person's iPhone was running it at 4:58 AM. It was
  not checked on a cloud iPhone, because those minutes are used up on both accounts (they reset
  3 January and 19 January).
- The computers service runs Worker version `bd59ba5a` from `main`, deployed as Worker code only.
  No computer image has been built and pinned since the box image of 21 December (pool:
  8 December; desktop and task: 28 November), so merged changes to files inside an image are not on
  any computer. They need an image build and pin, which restarts computers.
- More computers fixes wait with the security and billing work and are not live. Phone #372 (going
  back to a saved day) stays unpublished until one of them is.
- Left open on purpose: #635 (to be replaced), #682 (do not merge), and #459, #513, #514 and #521
  (parked). Phone #370 (lock screen status) is pushed but over the app's module and bundle budgets,
  and needs a native build.
- Cloud homes stay on Claude Code 2.1.316. It answers on both 5.6 models. The shared pool image
  carries that version only, so moving the pin needs a pool image with both versions first;
  `scripts/docker-image.test.ts` fails otherwise.

**Switches**

- On unless set to `false`: `features.pageTools`, `features.settledInputs`, `features.clickWatch`.
  `settledInputs` showed no gain in its one comparison and adds about 2 seconds to a click.
- Off until proven live: `features.codeMap`, `features.exactApprovals`, `features.clickGuard`,
  `features.keyWatch`, `features.specialize`, `features.skillSuggestions`,
  `features.desktopTools` (also needs `DESKTOP_TREE` and a new desktop image).
- Also off: `taskTable`, `firstTasks`, `liveStatus`, `safeMode`, `routineChecks`, `wakeGate`,
  `morningCheck`, `answeredWithout`, `stuckCheck`, `lightSummaries`, `pointerBriefs`,
  `screenRecord`, `screenMemory`, `codexIdleCompaction`.

**Not proven or not checked**

- #674 turned `pageTools`, `settledInputs` and `clickWatch` on by default after a partial live
  check. No other switch was proven live, so no other default changed. The test homes had spent the
  day's free model quota (it resets at 4 PM Pacific) and hold no Claude or ChatGPT sign-in.
- Page tools and the settled screen have only a small same-model comparison, 6 runs an arm: page
  tools looked better, the settled screen saved nothing.
- The offline scorecard (`pnpm eval`) uses a scripted model, so none of its numbers is about a
  real model. On `a875b7e81` with auto review on, all 15 scenarios pass, and turning `pageTools`
  and `settledInputs` off changes no score. With auto review off, which is the product default,
  completion under friction passes 2 of 3 and planted instructions 0 of 5.
- The Kaggle task files ran on the real `kaggle-benchmarks` 0.6.3 against a scripted server
  (#707). Nothing was pushed to Kaggle, and no Kaggle key or live model was used.
- The desktop reader's direct proof passed in CI (run 51502852308). Its probe on a test computers
  Worker has not run.
- Claude Opus 5.6 and Sonnet 5.6 are not in the proven table in
  `server/laterdog/defer-by-model.ts`, so a chat on them sends every tool up front. Opus 5.6 is the
  default for new choices. Proving it needs an isolated machine with a signed-in test account and a
  test home with a dog's turn running (`docs/verification/harness-and-instructions.md`).
- On a real Mac: the menu bar item, the screen memory and exact approvals.

**Older parts of this file**

Sections 2.4 and Lane A are the 21 December snapshot. `b73ed631`, `74259685`, `13e1e9d2`,
`cb7bb205`, `89e6b9ea`, `7aecd3c8` and `9fc67378` moved to their own computers on 22 December (do
not promote them again), and Cloud home releases are no longer held. Lane A's safety rules still
apply. Never deploy a computers build from before #641.

**Next, in order**

1. Live proofs, then a gated pull request for each switch that passes. Recipes with pass marks are
   in `/Volumes/fable-work/NEXT/survey-2026-12-23.md`, section "proofs".
2. The phone check on a cloud iPhone, when minutes return.
3. A shared pool image that carries Claude Code 2.1.316 and a newer one, then the home's pin.
4. A live-model arm for the scorecard, then push the Kaggle tasks.

**The person's to decide or do**

1. Update the Mac app: the update icon at the bottom of its sidebar, then Restart to update.
2. Sign Grok in again on the Cloud home.
3. Anthropic first for included AI: in the Secrets Store, alias `LATERDOG_ANTHROPIC` to
   `laterdog_anthropic_default`, then set `ANTHROPIC_FIRST` to `"1"`. Keep the AI Gateway cap of
   $16 a day. This path has been tested only against a fake upstream: run `pnpm run eval:haiku` in
   `deploy/laterdog/computers` first.
4. The price, $20 or $10 a month (the computers service is set to $10 today,
   `PLAN_PRICE_CENTS`). Then Square, and publish the site with a pricing section
   (`later-dog-site` `main` has had none since 15 October; do not restore the old "Coming soon" one
   unchanged) and without the old "Kimi K2.6" mentions (9 lines in 6 files; its draft #7 removes
   them, but says its build failed).
5. Sign a Claude or ChatGPT test account into a test home, for the live proofs and the 5.6
   rare-tool check.
6. Allow a computer image build and pin. It restarts computers.
7. Whether Auto-review should be on by default. It is off, and with it off the offline
   planted-instruction track passes none of its four attack cases (`docs/approval-levels.md`).
8. Whether the settled screen stays on.

The security and billing work has its own private handoff,
`/Volumes/fable-work/HANDOFF-12-21/SECURITY-BILLING-HANDOFF.md`; leave that work to its session
unless the user asks you to take it over. One train at a time.

### 2.1 Workspace and Runtime Layout

| Path | Role | Rule |
| --- | --- | --- |
| `/Users/jacoblopez/code/dog` | Live `later.dog Dev` checkout (`main` at `7a7488cc7`) | Never edit, switch branches, build, or restart Dev here. |
| `/Volumes/fable-work/EGRESS/wt` | Clean detached `origin/main` checkout holding shared `node_modules` | Keep clean on detached `origin/main`; symlink new worktrees' `node_modules` here and run `scripts/train.mjs`, `scripts/release.mjs`, and `scripts/live-deploy.mjs` from here. |
| `/Volumes/fable-work/GAP/DOGS200/wt` | Parked branch `claude/box-light-work` (`001c6cf54`) | Leave untouched unless explicitly directed. |
| `/Volumes/fable-work/GAP/PROVE/wt` | Parked branch `claude/attachment-bare-name` (`d0eea1719`, PR `#524`) | Leave untouched unless explicitly directed. |
| `/Volumes/fable-work/GAP/TRAIN/wt` | Parked detached checkout (`1eec60246`) | Leave untouched unless explicitly directed. |
| `/Volumes/fable-work/GAP/WEST/wt` | Parked branch `claude/home-pieces-together` (`708e1239d`, PR `#521`) | Leave untouched unless explicitly directed. |
| `/Volumes/fable-work/` | APFS external workspace volume | Put every new git worktree, temporary scratch directory, and `LATERDOG_BUILD_DIR=/Volumes/fable-work/GAP/build` here so the 228 GiB internal SSD stays clear. |

Runtime requirements for every shell command:

- Always load Node 24 first: `source ~/.nvm/nvm.sh && nvm use 24 >/dev/null`.
- Always use `pnpm` (never `npm`).

### 2.2 Session-Start Freshness Check

Run this read-only check before starting Lane A so you reconcile any merge or deploy that landed after this handoff was committed:

```bash
source ~/.nvm/nvm.sh && nvm use 24 >/dev/null
git -C /Volumes/fable-work/EGRESS/wt fetch origin main
git -C /Volumes/fable-work/EGRESS/wt log -n 10 --oneline origin/main
cd /Volumes/fable-work/EGRESS/wt && node scripts/release.mjs status
cf workers versions list laterdog-computers | head -n 20
cf containers usage
```

### 2.3 Landed Baseline on `origin/main` (PRs `#614`–`#623`)

All ten PRs below passed full 20-part remote merge gates (`scripts/train.mjs`) and landed on `main`, `dev`, and `staging`:

| PR | Merge SHA on `origin/main` | What Landed |
| --- | --- | --- |
| `#614` | `970f9521d` | Shared-box cache hygiene and btrfs extent deduplication; upgraded retiring DeepSeek Workers AI model to `@cf/deepseek-ai/deepseek-v4.1-flash-1214`. |
| `#615` | `28e4ee68f` | Lazy-loaded unselected dog transcripts and filtered single-bot reconciliation to speed boot. |
| `#616` | `863ee69a6` | Hardened box disk reclamation: zero-heredoc execution, multi-extent FIEMAP pre-filter, 5-minute budget resume, and reclaim-before-save ordering. |
| `#617` | `e13e5bc24` | Hardened Square checkout, upgraded retired typing model to `@cf/ibm-granite/granite-4.0-h-micro`, corrected Workers AI pricing, and enabled ElevenLabs TTS (`ELEVENLABS_MODE: "secret"`, `eleven_flash_v2_5`). |
| `#618` | `525fc9f6d` | Sped up the 20-part remote gate and slow tests without weakening protocol invariants: wall time dropped from 10–11 min to 7–8 min, slowest shard from 614 s to 441 s (-28%), machine-minutes from 154 to 115 (-25%), and gate cost from `$0.45` to `$0.35` (-22%). |
| `#619` | `3be4e90fc` | Decomposed `server/index.ts`, extracting `server/laterdog/sse-hub.ts`, `server/routes/events.ts`, `server/laterdog/card-resumes.ts`, `server/laterdog/skill-requests.ts`, and `server/laterdog/trusted-approval.ts`. |
| `#620` | `d2c7d6189` | Fixed `PersonalBox` rest leaks (cleaning `/var/lib/laterdog/dogs/<dog>/data`, `engine-upper`, and unmounting `engine` on rest), unified disposable path excludes (`box-disposable.ts` / `box-disposable.mjs`), hid foreign dog overlay mounts in `container/enter-dog`, raised incremental save cadence to 30 min for `>500 MiB` dogs, and protected heavy dogs (`>1.5 GiB`) from `RETIRE_DAILY`. |
| `#621` | `2a52f1bb1` | **Phase 2A:** Added custom container instance sizing (`lean`: `{ vcpu: 2, memoryMib: 4096, diskMb: 20000 }`; `micro`: `{ vcpu: 1, memoryMib: 2048, diskMb: 12000 }`) in `inputs.ts` and `computer.ts`, accurate custom-shape cost metering in `usage-cost.ts`, unified thin Tier-2 R2 carry in `carry.ts`, and bounded best-effort pre-sleep disk trim before `snapshotContainer()` (cleaning stale `/tmp` and caches, plus Rust `target/{debug,release/incremental,doc}` at `>=75%` disk while honoring `.laterdog-keep`). |
| `#622` | `eb2beb2d2` | **Phase 2B:** Added per-dog 1.5 GiB btrfs subvolume + qgroup quotas (`box-quota.ts`, fail-open when btrfs/qgroups are absent, configurable via `BOX_DOG_QUOTA_BYTES`), atomic lease-fenced heavy-dog promotion (`box-promote.ts`, `GET /v1/box/placements`, `POST /v1/box/desktops/:dog/promote`), byte-weight-aware sharding (`placeIn` with `weights`, optional `BOX_INSTANCE` override), and read-only `/opt/laterdog-tools` (checksummed Debian Trixie `ripgrep`, `jq`, `fd-find`, `sqlite3`, `btrfs-progs`, plus `pnpm@10.33.0`) in `scripts/box-image.mjs` and `Dockerfile.box`. |
| `#623` | `78eb3f42a` | **Phase 3:** Added the three-tier dog execution router (`server/laterdog/dog-runtime.ts`, integrated in `server/computers.ts` and `server/laterdog/cloud-computers.ts`, with opt-in `LATERDOG_TIER0_POOL` for stateless PoolHost turns and fail-open placement caching) and Worker-signed R2 cold-blob storage (`artifacts.ts`, `artifacts-routes.ts` at `/v1/artifacts/*`, and `container/dog-bin/laterdog-artifacts` with zero R2 keys inside containers and a 512 MiB cap). |

Note on the immediate post-`#623` rollout bridge: PR `#624` (`agy/box-image-rollout`, verified and entering the merge train) packages `dog-bin/laterdog-artifacts` (`0o755`) in `scripts/box-image.mjs`, pins `PersonalBox.images.box.image` in `deploy/laterdog/computers/wrangler.jsonc` to `registry.cloudflare.com/da1336ec3e3f7d9a4971022ae074c5d7/laterdog-computers-box@sha256:8810ccf2892af17a6356e14129ccfc60f6cb64f33096f3c76ef1256e24a6f683` (tag `p2-20261221-1901`, carrying `enter-dog` mount hiding, read-only `/opt/laterdog-tools`, and `laterdog-artifacts`), and flips `TRIAL_AI_FIRST` from `"workers-ai"` to `"xai"`. Confirm via Section 2.2 whether PR `#624` has already merged and deployed before starting Lane A.

### 2.4 Live Production State: Proven vs. Remaining

| Surface | Proven Live State | Remaining to Prove Live |
| --- | --- | --- |
| **Cloud home (`he6e3bd4d404f3dfb6be1a40b-home`)** | **The 2026-12-21 19:04Z freeze, cause proven:** the release rolled back that day did not cause it. The server sampled its own main thread after a stall, and a synchronous file check on a dog's mounted folder made while sampled never returned: the mount answered each sampling signal with interrupted and Node retried. The home was rolled back to `rel-89b3c7a23997`, which still samples, so it can freeze again until a release carries the fix. A home that stops answering is restarted within minutes. | **HOLD Cloud home releases until the freeze fix is on `origin/main` and a release of it is verified on an isolated test home** (healthy, with no `start profile` or `hold profile` line in its log). Then release with `scripts/release.mjs now --wait 1`. |
| **`laterdog-computers` Worker** | Verified live at version `92d3afd7-6f00-436b-9db0-78f97884d1a5` (Worker-only deploy from `d2c7d6189`, 0 container restarts, `GET /healthz` 200, `GET /v1/trials` 200, 100 events / 0 errors / 0 5xx in `o11y`). | Deploy `#621`–`#623`, the rebuilt box image digest, and `TRIAL_AI_FIRST: "xai"`; verify `GET /v1/box/placements`, `/v1/artifacts/*`, and 0 errors in `o11y`. |
| **`PersonalBox` shard `628ade1f` (`box:registry`, colo `DFW`, hint `wnam`)** | Disk stabilized at **10.4 of 18.6 GB** after dedup; heavy dog `74259685` (`3.8 GB compressed`) saving cleanly on 30-minute intervals with 0 failures and emitting the heavy-dog promotion notice. | Promote heavy dogs (`b73ed631` at 8.31 GiB compressed, `74259685` at 3.8 GiB, and other `>1.5 GiB` candidates) onto dedicated sleeping `lean` 20 GB `DogComputer` VMs and confirm `box:registry` drops below 25% disk usage (`<4.65 GiB / 18.6 GiB`) with zero data loss. |
| **R2 dog footprint baseline (`laterdog-box-state`, `box/registry/profiles/`)** | Measured across 139 dogs (34.95 GiB compressed): 8 dogs `>1.0 GiB` consume 57% of total storage (`b73ed631` 8.31 GiB, `74259685` 3.04–3.8 GiB, `13e1e9d2` 2.08 GiB, `cb7bb205` 1.89 GiB, `89e6b9ea` 1.61 GiB, `7aecd3c8` 1.50 GiB, `3ec8e21d` 1.04 GiB, `6da62b09` 1.01 GiB); 78 dogs are `<50 MiB` (56 are `<10 MiB`). | Re-measure R2 profile churn and shared-box disk headroom after heavy-dog promotions settle. |

### 2.5 Live Credits and Unit-Economics Reality (Verified 2026-12-21)

Every routing, product, and pricing decision must match these actual provider budgets:

| Provider / Resource | Current Status | Exact Operating Policy |
| --- | --- | --- |
| **Cloudflare Workers AI grant** | **EXPIRED** — only **10,000 free Neurons/day** (`~$0.11/day`) remain; overage bills cash. | Set `TRIAL_AI_FIRST: "xai"` in `deploy/laterdog/computers/wrangler.jsonc` so chat completions ride active xAI credits. Reserve Workers AI for ultra-cheap typing suggestions (`@cf/ibm-granite/granite-4.0-h-micro`, ~0.27 Neurons/call) and `@cf/cloudflare/clef-2` decisions so daily usage stays inside the 10,000 free Neurons. |
| **Cloudflare core credits** | **`$244,000` ACTIVE through March 2, 2027** (Workers, Containers, Durable Objects SQLite, R2). | Use Workers, Containers, DO SQLite, and R2 aggressively for architectural leverage while building for post-March 2 unit economics now. |
| **xAI credits** | **`$9,000` ACTIVE.** | Primary included chat backend for trials and included AI (`TRIAL_AI_FIRST: "xai"`). |
| **Anthropic credits** | **`$500/month` (not `$1,500/month`).** | The existing AI Gateway `anthropic-daily` cap of **`$16/day` (`$480/month`)** is already accurately sized. **Do not raise this cap.** Only Jacob's human-gated Secrets Store alias (`LATERDOG_ANTHROPIC -> laterdog_anthropic_default`) and `ANTHROPIC_FIRST: "1"` remain (see Lane H). |
| **ElevenLabs credits** | **ACTIVE.** | Active under `ELEVENLABS_MODE: "secret"` (`eleven_flash_v2_5`) for paid `plan` and `owner` tiers only (`ELEVENLABS_CHARS_PER_DAY: "100000"`, `ELEVENLABS_PLAN_CHARS_PER_DAY: "1000"`). |
| **Post-March 2 target SaaS economics** | **`$20/month` plan targeting >=50% gross margin.** | Custom `lean` 20 GB VMs (`{ vcpu: 2, memoryMib: 4096, diskMb: 20000 }`, `$0.041/hr` idle awake / `$0/hr` asleep vs. `standard-4` `$0.113/hr` idle / `$81.40/mo` 24/7) and `micro` 12 GB VMs (`{ vcpu: 1, memoryMib: 2048, diskMb: 12000 }`, `$0.021/hr` idle) reduce typical customer compute COGS from `$84+/mo` to **`$5.50–$7.50/mo`** (62–72% gross margin before models), reduce owner 150-dog load from `~$750/mo` (`~$25/day`) to **`~$220–$255/mo`** (`$7.30–$8.50/day`), and eliminate ~98% of Container-to-R2 tar upload churn (`$0.025/GB` above 1 TB/mo). |

---

## 3. Hard Operational Guardrails and Verification Commands

### 3.1 Non-Negotiable Operational Rules

1. **Never edit `/Users/jacoblopez/code/dog` or restart `later.dog Dev`.** That checkout runs Jacob's live Dev app ([dev-app.md](dev-app.md)). Do all editing, testing, and building in worktrees under `/Volumes/fable-work/`. If a `server/` or `electron/` change ever needs a Dev restart, ask Jacob to choose **later.dog Dev → Restart later.dog Dev**.
2. **Never cut live Cloud home turns.** Release server and window bundles exclusively with `node scripts/release.mjs now --wait 1` (see [releases.md](releases.md)). Never pass `--hand-over`.
3. **Never write comments in code.** `scripts/no-comments.test.ts` fails on any comment other than tool directives (lint/test pragmas) and upstream licence notices. Run `node scripts/no-comments.ts --write` if needed before committing.
4. **Describe `later.dog` strictly on its own terms.** Name external tools, models, and services only where `later.dog` directly integrates with or runs them. Never name competitor agent products, never cite external studies or captures, and always link the repository as `github.com/woodbeary/later-dog` (hyphen, not dot). `scripts/brand-links.test.ts` enforces this across all tracked files except `NOTICE` and `pnpm-lock.yaml`.
5. **Keep docs clean and link-checked.** `scripts/instruction-text.test.ts` rejects dated filenames (`YYYY-MM-DD*.md`) under `docs/`, enforces the byte ceiling on `AGENTS.md` / `CLAUDE.md`, verifies skill exports match `pnpm laterdog:skills`, and verifies every relative Markdown link resolves to an existing file.
6. **Never commit, log, or print secrets.** Never expose admin Bearer tokens, API keys, vault secrets, session tokens, or Cloudflare container registry credentials in terminal output, PR descriptions, docs, or tests.
7. **Never change live Square pricing or publish `~/code/later-dog-site` without Jacob's explicit `$10` vs. `$20` sign-off.** Keep `PLAN_PRICE_CENTS`, `SQUARE_PLAN_VARIATION_ID`, and the marketing site untouched until Jacob approves Lane H.
8. **Verify mutations only against isolated fixtures.** Follow [docs/verification/README.md](../verification/README.md); never run destructive or synthetic checks against Jacob's live data or live dogs.
9. **Respect the Cloudflare CLI split.** Use `cf` for Cloudflare account, zone, R2, and telemetry operations. Use Wrangler only for container Worker deploys through `scripts/live-deploy.mjs` (full `wrangler deploy`, never partial API setting patches).
10. **Clean up temporary worktrees and branches.** Remove merged worktrees under `/Volumes/fable-work/` with `git -C /Users/jacoblopez/code/dog worktree remove` and `git worktree prune`, keeping `/Volumes/fable-work/EGRESS/wt` clean on detached `origin/main` and leaving `GAP/{DOGS200,PROVE,TRAIN,WEST}` untouched.

### 3.2 Standard Command Reference

**Create a fresh worktree on APFS `/Volumes/fable-work`:**

```bash
source ~/.nvm/nvm.sh && nvm use 24 >/dev/null
git -C /Users/jacoblopez/code/dog fetch origin main
git -C /Users/jacoblopez/code/dog worktree add -b <branch-name> /Volumes/fable-work/<LANE>/wt origin/main
ln -s /Volumes/fable-work/EGRESS/wt/node_modules /Volumes/fable-work/<LANE>/wt/node_modules
```

**Fast local verification before pushing a PR:**

```bash
source ~/.nvm/nvm.sh && nvm use 24 >/dev/null
pnpm vitest run scripts/no-comments.test.ts scripts/brand-links.test.ts scripts/instruction-text.test.ts
pnpm lint
NODE_OPTIONS=--max-old-space-size=4096 pnpm run typecheck
pnpm i18n:check
pnpm --dir deploy/laterdog/computers run check
PATH="/opt/homebrew/opt/gnu-tar/libexec/gnubin:$PATH" pnpm --dir deploy/laterdog/computers test
pnpm --dir deploy/laterdog/computers exec wrangler deploy --dry-run --containers-rollout=none
pnpm pr-check
```

**Full 20-part remote merge train (run one train at a time from clean `/Volumes/fable-work/EGRESS/wt`):**

```bash
source ~/.nvm/nvm.sh && nvm use 24 >/dev/null
cd /Volumes/fable-work/EGRESS/wt && git fetch origin main && git checkout --detach origin/main
LATERDOG_BUILD_DIR=/Volumes/fable-work/GAP/build node scripts/train.mjs <PR1> [PR2 ...]
```

**Safe live Worker deploy (`laterdog-computers`, see [live-deploys.md](live-deploys.md)):**

```bash
source ~/.nvm/nvm.sh && nvm use 24 >/dev/null
cd /Volumes/fable-work/EGRESS/wt && git fetch origin main && git checkout --detach origin/main
node scripts/live-deploy.mjs computers --check-only
node scripts/live-deploy.mjs computers
# If active sessions block a container rollout, deploy Worker code only first:
node scripts/live-deploy.mjs computers --containers-rollout=none
```

**Safe Cloud home release, status, and rollback (never use `--hand-over`):**

```bash
source ~/.nvm/nvm.sh && nvm use 24 >/dev/null
cd /Volumes/fable-work/EGRESS/wt && git fetch origin main && git checkout --detach origin/main
LATERDOG_BUILD_DIR=/Volumes/fable-work/GAP/build node scripts/release.mjs now --wait 1
node scripts/release.mjs status
# Roll back if a release regresses:
node scripts/release.mjs rollback --wait 1
```

**Rebuild and push the `PersonalBox` container image (never print registry credentials):**

```bash
source ~/.nvm/nvm.sh && nvm use 24 >/dev/null
cd /Volumes/fable-work/EGRESS/wt
# Authenticate crane using Wrangler's ephemeral registry credentials without echoing secrets, then build:
node scripts/box-image.mjs \
  --base <task-image-ref-from-deploy/laterdog/computers/wrangler.jsonc> \
  --to registry.cloudflare.com/da1336ec3e3f7d9a4971022ae074c5d7/laterdog-computers-box:<tag> \
  --work /Volumes/fable-work/GAP/build
```

**Live health, placement, and telemetry checks:**

```bash
curl -fsS https://cloud.later.dog/healthz
curl -fsS https://cloud.later.dog/v1/trials
cf containers usage
cf o11y telemetry query --body '{"queryId":"computers-health","view":"events","limit":100,"timeframe":{"from":<epochMsFrom>,"to":<epochMsTo>},"parameters":{"datasets":["cloudflare-workers"],"filters":[{"key":"$workers.scriptName","operation":"eq","type":"string","value":"laterdog-computers"}]}}'
```

---

## 4. Ordered Execution Backlog (Lanes A–H)

Execute these lanes in order unless Jacob prioritizes a specific lane. Every code-changing lane lands via a clean PR, passing focused tests, `scripts/no-comments.test.ts`, `scripts/brand-links.test.ts`, `scripts/instruction-text.test.ts`, `pnpm lint`, typechecks, and a full `VERDICT: PASS` run of `scripts/train.mjs`.

| Lane | Focus | Effort | Dependencies | Primary Seams |
| --- | --- | --- | --- | --- |
| **A** | Live Rollout Verification and Heavy-Dog Promotion | High | None (start here) | `deploy/laterdog/computers/wrangler.jsonc`, `scripts/box-image.mjs`, `box-promote.ts`, `server/laterdog/dog-runtime.ts` |
| **B** | Allocated Work Allowance UX and Managed-Cloud Value | Standard / High | Lane A live | `src/components/IncludedUsage.tsx`, `PlanBilling.tsx`, `UsageSection.tsx`, `server/routes/included-usage.ts`, `trial-registry.ts` |
| **C** | Five Out-of-Model Computer-Use Safety and Reliability Controls | High / Max | None | `electron/cua.mjs`, `mcp-screen.ts`, `box-screen.ts`, `card-resumes.ts`, `trusted-approval.ts`, `src/state/send-outbox.ts` |
| **D** | Shared Code Graph over MCP on Durable Object SQLite | High / Max | Lane A live | `deploy/laterdog/computers/src/environments.ts`, `mcp.ts`, `mcp-tools.ts`, `server/laterdog/mcp.ts` |
| **E** | Accessibility-Tree-First Capture and Local Mac Memory MCP | High / Max | Lane C recommended | `mcp-screen.ts`, `box-screen.ts`, `start-desktop.sh`, `electron/cua.mjs`, `electron/mac-permissions.mjs` |
| **F** | Cost-Tiered Model Routing and Closed-Loop Dog Specialization | High / Max | None | `server/drivers/openai-compat.ts`, `deploy/laterdog/computers/src/ai.ts`, `src/components/SoulField.tsx`, `evals/skill-bench/` |
| **G** | Automated Red-Teaming, Visual Regression, and 5-Track Benchmark Suite | High / Max | Lanes C and E strengthen tracks | `evals/`, `server/laterdog/vault.ts`, `artifacts.ts`, `Revyl`, `NVIDIA/garak`, `Kaggle Benchmarks` |
| **H** | Human-Gated Commercial Launch Checklist | Operator-Only | Jacob's explicit sign-off | Cloudflare Secrets Store, `deploy/laterdog/computers/wrangler.jsonc`, `~/code/later-dog-site` |

---

### Lane A — Live Rollout Verification and Heavy-Dog Promotion

**Effort:** High.

**Objective:** Close the gap between merged code (`#621`–`#623`) and verified live production: confirm the new `PersonalBox` image and `TRIAL_AI_FIRST: "xai"` routing are live, release the latest Cloud home bundle, and promote heavy dogs off shared `PersonalBox` onto dedicated sleeping `lean` 20 GB `DogComputer` VMs without losing a byte of data.

**Owned Files and Seams:**

- `scripts/box-image.mjs`, `deploy/laterdog/computers/container/Dockerfile.box`, `deploy/laterdog/computers/container/enter-dog`, `deploy/laterdog/computers/container/dog-bin/laterdog-artifacts`
- `deploy/laterdog/computers/wrangler.jsonc` (`PersonalBox.images.box.image`, `TRIAL_AI_FIRST`)
- `deploy/laterdog/computers/src/box-promote.ts`, `deploy/laterdog/computers/src/box-routes.ts`, `deploy/laterdog/computers/src/box-quota.ts`
- `server/laterdog/dog-runtime.ts`, `server/computers.ts`, `server/laterdog/cloud-computers.ts`

**Architectural Invariants:**

- Never release a post-`89b3c7a23997` bundle to Jacob's live Cloud home until the 2026-12-21 19:04:28Z Node server freeze (observed on `rel-3be4e90fcc11` and rolled back to `rel-89b3c7a23997`) has a proven root cause, merged fix SHA on `origin/main`, and isolated/test-home verification. The cause was a CPU profiler sampling the main thread beside synchronous calls on mounted folders: a Cloud home starts no profiler (`server/laterdog/main-thread-sampling.test.ts`).
- Never promote a dog while it has an active running turn or unsaved desktop edits unless `POST /v1/box/desktops/:dog/promote` flushes and verifies SHA-256 checksums on both the Worker stream and the target container before committing `tier: "dedicated"`.
- Never delete an R2 profile during promotion; shared-box cleanup runs only after `DogPlacementRecord` atomically commits `tier: "dedicated"`.
- Keep Workers AI daily usage strictly inside the 10,000 free daily Neurons (`@cf/ibm-granite/granite-4.0-h-micro` typing + `@cf/cloudflare/clef-2` decisions).

**Done Means:**

1. `deploy/laterdog/computers/wrangler.jsonc` on `main` and live `laterdog-computers` both carry the rebuilt box image digest (containing `enter-dog` mount hiding, read-only `/opt/laterdog-tools`, and `dog-bin/laterdog-artifacts`) and `TRIAL_AI_FIRST: "xai"`.
2. Live `laterdog-computers` Worker serves `GET /healthz` (200), `GET /v1/trials` (200), `GET /v1/box/placements` (authenticated via admin Bearer from env/vault, never printed), and `/v1/artifacts/*` with 0 errors and 0 5xx in Cloudflare `o11y` telemetry.
3. Only after confirming the 19:04:28Z Cloud home Node freeze fix is merged on `origin/main` and verified against an isolated/test home, release latest `origin/main` safely to `he6e3bd4d404f3dfb6be1a40b-home` via `scripts/release.mjs now --wait 1` and confirm `node scripts/release.mjs status` reports clean steady-state health on the Phase 2 + Phase 3 server bundle.
4. `TRIAL_AI_FIRST: "xai"` is verified live so included chat traffic routes to xAI and Workers AI consumption stays within 10,000 Neurons/day.
5. Every heavy dog above 1.5 GiB compressed on `box:registry` (`b73ed631` 8.31 GiB, `74259685` 3.8 GiB, and remaining `promotionCandidates` from `GET /v1/box/placements` such as `13e1e9d2`, `cb7bb205`, `89e6b9ea`, `7aecd3c8`) is safely promoted onto its own dedicated sleeping `lean` 20 GB `DogComputer` VM via `POST /v1/box/desktops/:dog/promote`.
6. Live `[box]` telemetry proves `box:registry` (`628ade1f`) drops below 25% disk usage (`<4.65 GiB / 18.6 GiB`), zero data loss occurred on promoted dogs, zero `no-room` or `not-saved` errors occur across subsequent save rounds, and running `df -h` inside a box dog shows zero foreign `/var/lib/laterdog/dogs/<other>/engine` mounts.

---

### Lane B — User-Facing Weekly/Monthly Allocated Work Allowance UX and Managed-Over-BYOK Value

**Effort:** Standard for UI/i18n work; High if extending Worker metering contracts.

**Objective:** Give paying and trial users a transparent, calm view of their weekly and monthly allocated work allowance in Settings and Billing, and communicate why managed `later.dog Cloud` delivers better reliability and lower effective cost than raw bring-your-own-key setups.

**Owned Files and Seams:**

- Desktop UI: `src/components/IncludedUsage.tsx`, `src/components/PlanBilling.tsx`, `src/components/UsageSection.tsx`, `src/components/UsageCharts.tsx`, `src/lib/included-usage.ts`, `src/lib/cloud-plan-summary.ts`
- Home server: `server/routes/included-usage.ts`, `server/plan-usage.ts`, `server/usage-ledger.ts`
- Computers Worker: `deploy/laterdog/computers/src/trial-registry.ts`, `deploy/laterdog/computers/src/usage-reserve.ts`, `deploy/laterdog/computers/src/usage-cost.ts`, `deploy/laterdog/computers/src/artifacts.ts`, `deploy/laterdog/computers/src/speech-cache.ts`

**Architectural Invariants:**

- Show exact server-reported allowance consumption and reset timestamps rather than client-estimated counters; gracefully degrade when talking to an older Worker response shape.
- Keep Settings copy clear and factual: explain managed efficiencies concretely — sleep-on-idle `lean`/`micro` VMs (`$0/hr` asleep), ephemeral prompt caching (`cache_control: ephemeral`), shared speech caching (`speech-cache.ts`), read-only baked toolchains (`/opt/laterdog-tools`), shared repo environments (`environments.ts`), and zero-key Vault/Secure Form authentication.
- Do not alter live Square price constants (`PLAN_PRICE_CENTS`, `SQUARE_PLAN_VARIATION_ID`) in this lane; read the active plan configuration dynamically.

**Done Means:**

1. Settings → Usage / Billing displays four clear user-facing allowance meters with progress bars, current period totals, and explicit weekly/monthly reset dates: **Active Compute Hours**, **Included AI**, **Voice (ElevenLabs / Aura)**, and **Cloud Artifacts** (`/v1/artifacts/*` storage).
2. Both daily/weekly pacing and monthly cycle resets are accurately backed by Worker/server APIs and covered by unit tests across trial, paid `plan`, and `owner` tiers (including approaching-limit and over-allowance top-up messaging states).
3. Managed Cloud value copy clearly communicates zero-maintenance efficiencies without naming external competitor products (`scripts/brand-links.test.ts` passes) and without breaking localization (`pnpm i18n:check` passes).
4. Isolated fixture UI verification proves desktop rendering in both light and dark themes with zero layout overflow, and the full remote merge gate (`scripts/train.mjs`) returns `VERDICT: PASS`.

---

### Lane C — Five Out-of-Model Computer-Use Safety and Reliability Controls

**Effort:** High / Max.

**Objective:** Move critical computer-use safety and idempotency guarantees out of model prompting and into deterministic server, Electron, and Worker code so desktop automation cannot click stale screens, duplicate irreversible actions across disconnects, bypass exact user consent, or falsely claim completion.

**Owned Files and Seams:**

- Cloud desktop control: `deploy/laterdog/computers/src/mcp.ts`, `deploy/laterdog/computers/src/mcp-screen.ts`, `deploy/laterdog/computers/src/mcp-tools.ts`, `server/laterdog/box-screen.ts`, `server/laterdog/box-browser.ts`
- Local Mac/Linux/Windows control: `electron/cua.mjs`, `electron/cua-grant.mjs`, `server/mac-approval.ts`
- Approvals, card resumes, and outbox reliability: `server/laterdog/trusted-approval.ts`, `server/laterdog/device-approval.ts`, `server/laterdog/card-resumes.ts`, `server/drivers/chat-tool-approval.ts`, `src/state/send-outbox.ts`, `src/lib/outbox.ts`

**Architectural Invariants (All Five Controls Required):**

1. **Separation of Authority:** Untrusted observations (screenshots, accessibility trees, web DOM text, terminal output from untrusted pages/repos) are strictly data and can never grant or widen execution authority, vault access, or approval mode. Policy checks execute exclusively in server/Worker/Electron code outside the model loop.
2. **Observation-Bound Actions:** Every mutating UI action (`click`, `double_click`, `type`, `key`, `drag`, `scroll`) carries an expected observation token (a deterministic hash/generation of the captured screen or accessibility tree). Immediately before input injection on both cloud desktops and local `cua-driver`, the executor compares the current observation hash against the bound token; if the screen shifted underneath, the action fails closed without injecting input and returns a fresh observation.
3. **Reconciliation Instead of Replay:** Across `card-resumes.ts`, `src/state/send-outbox.ts`, and computer-action calls, network blips, Worker reconnects, and server restarts never blindly replay irreversible side effects (form submissions, purchases, outbound messages, card answers). Every mutating action uses a durable idempotency key and reconciles persisted receipts/target state before retrying.
4. **Exact-Call Approvals:** User approvals in `trusted-approval.ts`, `device-approval.ts`, and `chat-tool-approval.ts` bind structurally (and by digest) to the exact tool name, normalized arguments, target computer/origin, and observation hash. Modifying any argument or retrying against a changed screen invalidates the approval and forces a fresh user decision.
5. **Evidence-Gated Completion:** A computer-use turn or delegated desktop task cannot settle as `done` purely on model prose. The harness requires recorded, verifiable post-action evidence (a post-action observation check, tool exit receipt, or persisted artifact digest) matching the declared verification condition before marking the task complete.

**Done Means:**

1. All five controls are enforced deterministically outside model prompts across both cloud desktop (`mcp-screen.ts` / `box-screen.ts`) and local Mac (`electron/cua.mjs`) execution paths, plus `card-resumes.ts`, `trusted-approval.ts`, and `src/state/send-outbox.ts`.
2. Fault-injection tests prove: (a) a screen change between observation and click aborts input injection cleanly with zero clicks sent; (b) a disconnect mid-action reconciles durable state instead of sending a duplicate submission; (c) mutating a single argument or screen hash invalidates a previously granted exact-call approval; (d) a model claiming completion without recorded post-action evidence is held open or flagged incomplete rather than marked done; and (e) adversarial text on screen cannot escalate authority.
3. All unit, e2e, Electron node tests (`pnpm test:electron`), `deploy/laterdog/computers` tests, and the full 20-part remote merge gate (`scripts/train.mjs`) pass with `VERDICT: PASS`.

---

### Lane D — Shared Code Graph over MCP on Cloudflare Durable Object SQLite

**Effort:** High / Max.

**Objective:** Eliminate redundant repo-wide grepping and repeated full-file reads across parallel dogs by indexing each repository's symbol, import, call, and impact graph once per commit into Cloudflare Durable Object SQLite + R2 and exposing fast graph queries over MCP.

**Owned Files and Seams:**

- Environment build & commit indexing: `deploy/laterdog/computers/src/environments.ts`, new code-graph Durable Object and indexer modules under `deploy/laterdog/computers/src/` (and container indexer tooling in `scripts/box-image.mjs` / `Dockerfile.box`)
- Guest-daemon multiplexing & MCP serving: `deploy/laterdog/computers/container/box-agent.mjs`, `deploy/laterdog/computers/src/mcp.ts`, `deploy/laterdog/computers/src/mcp-tools.ts`, `server/laterdog/mcp.ts`, `server/mcp-bridge.ts`
- Benchmarks: new reproducible benchmark script under `scripts/` or `evals/` validated against [benchmark-checklist/SKILL.md](../../.agents/skills/benchmark-checklist/SKILL.md)

**Architectural Invariants:**

- Index once per `(repository, commitSha)` using Tree-sitter and/or SCIP, storing queryable symbol/edge tables in Durable Object SQLite and cold index snapshots in R2, triggered automatically during `environments.ts` builds and incremental `git fetch` maintenance.
- Multiplex MCP access to the Shared Code Graph and cold-blob artifact helpers through the existing guest daemon (`deploy/laterdog/computers/container/box-agent.mjs`) so dogs reach both services with zero extra open container ports and zero R2 or Worker credentials stored inside the container filesystem.
- Expose three deterministic, bounded, read-only MCP tools to every dog working on that repository:
  - `cg_symbol`: resolve definitions, signatures, file paths, and exact line ranges for a symbol or file.
  - `cg_callers`: return direct and transitive callers/importers of a symbol with bounded depth and pagination.
  - `cg_impact`: compute affected files, exports, and test targets for a set of changed files or symbols.
- Enforce strict per-account/repository tenant isolation (no cross-account symbol leakage) and fail open cleanly to standard file/search tools when a repository has no fresh index yet.
- Track commit-SHA freshness explicitly so dogs never receive stale line numbers without a clear `stale_commit` / dirty-diff warning.

**Done Means:**

1. Tree-sitter/SCIP indexing runs cleanly inside `environments.ts` repository builds and persists a commit-keyed graph in DO SQLite + R2 with incremental updates on new commits.
2. `cg_symbol`, `cg_callers`, and `cg_impact` are live over MCP (multiplexed through `box-agent.mjs` with zero extra open container ports alongside artifact helpers) with schema validation, strict tenant isolation tests, staleness reporting, and bounded response sizes.
3. A fair, repeated, end-to-end benchmark (adhering to [benchmark-checklist/SKILL.md](../../.agents/skills/benchmark-checklist/SKILL.md)) comparing identical coding navigation tasks on `woodbeary/later-dog` with and without the MCP code graph measures token and tool-call reductions against the target of **~50% fewer tokens and ~65% fewer tool calls per coding turn**, with verbatim measurements recorded in the PR.
4. Full `deploy/laterdog/computers` checks, Worker dry-run, and the 20-part remote merge gate (`scripts/train.mjs`) pass with `VERDICT: PASS`.

---

### Lane E — Accessibility-Tree-First Desktop Capture and Optional Local Mac Memory MCP

**Effort:** High / Max.

**Objective:** Cut desktop-automation vision token cost by 5–10x by reading structured accessibility trees before taking screenshots, and add an opt-in, strictly local-only macOS Accessibility-Tree memory ring buffer so dogs working with Jacob on his Mac have immediate context without hand-holding or uploading screen history.

**Owned Files and Seams:**

- Cloud desktops (`PersonalBox` / `DogComputer`): `deploy/laterdog/computers/src/mcp.ts`, `deploy/laterdog/computers/src/mcp-screen.ts`, `deploy/laterdog/computers/src/mcp-tools.ts`, `deploy/laterdog/computers/container/start-desktop.sh`, `server/laterdog/box-screen.ts`, `server/laterdog/box-browser.ts`
- Local Mac (`later.dog.app`): `electron/cua.mjs`, `electron/mac-permissions.mjs`, new local memory ring buffer + MCP modules under `electron/` and `server/laterdog/`, `src/lib/mac-cua-permissions.ts`, Settings UI for opt-in allowlist and pause/wipe controls

**Architectural Invariants:**

- **Cloud desktops (AT-SPI / DOM first):** Extract a compact, normalized Linux AT-SPI accessibility tree (and Chromium DOM accessibility snapshot where available) with stable element IDs, roles, names, bounding boxes, and an observation hash (feeding directly into Lane C's Observation-Bound Actions). Fall back to raster screenshots only when explicitly requested for visual verification, when AT-SPI yields an empty/opaque surface (e.g., canvas/PDF/media), or when an action fails.
- **Local Mac Memory MCP (privacy-first, local-only):**
  - Strictly **opt-in and default-off**; requires explicit user enablement and verified macOS Accessibility permission (`electron/mac-permissions.mjs`).
  - Stores a bounded, deduplicated Accessibility-Tree text ring buffer in **local SQLite on the Mac only** — never uploaded to Cloud home, Workers, or R2.
  - Enforces a **per-app allowlist** (defaulting to password managers, banking apps, and private/incognito browser windows strictly excluded) and strips password/secure-text fields at capture time before writing to SQLite.
  - Exposes bounded read-only query tools over the local MCP server with an instant menu/Settings **Pause** toggle and **Clear history** action.

**Done Means:**

1. Cloud desktop tools return compact AT-SPI / DOM accessibility snapshots by default with stable element targeting and automatic screenshot fallback for opaque or visually verified steps.
2. Controlled before/after desktop task measurements demonstrate **5–10x lower vision/observation token volume** on standard browser and desktop tasks without reducing task success rate.
3. Local Mac Memory MCP passes Electron and server tests proving: default-off behavior, strict per-app allowlist filtering, redaction of secure text fields, bounded ring-buffer eviction in local SQLite, zero network/cloud sync, and immediate pause/wipe enforcement.
4. Full tests, `pnpm test:electron`, `pnpm i18n:check`, and the 20-part remote merge gate (`scripts/train.mjs`) pass with `VERDICT: PASS`.

---

### Lane F — Cost-Tiered Model Routing and Closed-Loop Dog Specialization

**Effort:** High / Max.

**Objective:** Stretch active frontier credits (`$500/month` Anthropic, `$9,000` xAI) by routing long-context routine and grind workloads to ultra-low-cost 3B-active MoE endpoints (`nvidia/Nemotron-Labs-Cascade-3-30B-A3B`), and give users a safe, held-out-evaluated "Specialize this Dog" loop that continuously improves a dog's Soul and Skills from real corrections.

**Owned Files and Seams:**

- Cost-tiered routing: `server/drivers/openai-compat.ts`, `deploy/laterdog/computers/src/ai.ts`, `deploy/laterdog/computers/src/index.ts`, `server/laterdog/account-choice.ts`, `server/usage-ledger.ts`, `server/model-prices.ts`
- Fleet warm-pool and snapshot lifecycle: `deploy/laterdog/computers/src/pool-line.ts`, `deploy/laterdog/computers/src/computer.ts`, `deploy/laterdog/computers/src/environments.ts`, `deploy/laterdog/computers/src/task-line.ts`
- Closed-loop specialization: `src/components/SoulField.tsx`, `src/components/bot-settings/SkillsSection.tsx`, `server/skill-learn.ts`, `server/skills.ts`, `evals/skill-bench/`, new specialization pipeline under `server/laterdog/`

**Architectural Invariants:**

- **Lookahead Warm Pools and Two-Stage Idle Suspend (`PoolLine` / `DogComputer`):** Maintain a bounded lookahead warm pool on `PoolLine` for instant stateless turn dispatch, and run a two-stage idle suspend lifecycle on `DogComputer`: Stage 1 keeps the VM briefly warm-parked across rapid back-to-back turns without paying snapshot overhead, and Stage 2 runs pre-sleep trim plus durable `snapshotContainer()` commit into `$0/hr` sleep on sustained idle.
- **Cost-Tiered Model Routing:**
  - Support routing high-context (up to 1M context) terminal output grinding, log triage, summarization, and routine monitoring turns to low-cost OpenAI-compatible inference endpoints running `nvidia/Nemotron-Labs-Cascade-3-30B-A3B` (3B-active MoE), while preserving Anthropic (`$500/mo`) and xAI (`$9,000`) credits for frontier planning, architecture, and code review.
  - Never silently override an explicitly pinned dog model or user-selected account; record requested, routed, and actual reported model + cost transparently in `server/usage-ledger.ts`.
  - Escalate cleanly to a frontier model if the low-cost tier fails tool schemas, hits repeated retries, or detects high-risk mutations.
- **Closed-Loop "Specialize this Dog" Workflow (Cloudflare-Native Golden-Snapshot Rollouts):**
  - Mine a dog's approved turns versus user-corrected turns (never leaking secrets, vault values, or cross-dog private data).
  - Partition mined examples using **strict temporal and group holdout splits** (no conversation or task family split across train and holdout).
  - Run **Automated Prompt Optimization (APO)** on the dog's Soul and Skills first; keep optional LoRA/SFT dataset export on open weights strictly scoped to high-volume structured extraction tasks where prompt optimization plateaus.
  - Execute parallel candidate vs. baseline evaluation rollouts directly on Cloudflare (`$244K` credits, no separate Kubernetes cluster required) by forking isolated machines from a single pre-baked golden snapshot via `environments.ts` + `TaskLine` + native Container Snapshots.
  - Gate promotion on held-out evaluation: score candidate Soul/Skill revisions against the current baseline on the held-out split (`evals/skill-bench/` harness), store full versioned diff + metrics, and **automatically revert** if held-out score does not strictly beat baseline or regresses safety assertions.

**Done Means:**

1. Lookahead warm pools (`PoolLine`) and two-stage idle suspend (`DogComputer` warm-park vs. durable `snapshotContainer()`) are tested and verified without breaking sleep budgets or pre-sleep hygiene.
2. `nvidia/Nemotron-Labs-Cascade-3-30B-A3B` works end-to-end through `server/drivers/openai-compat.ts` and cost-tiered routing policy, with accurate context-window handling, transparent ledger attribution, pinned-model respect, and automatic frontier escalation on failure.
3. "Specialize this Dog" runs end-to-end on isolated fixtures (and supports parallel Cloudflare-native golden-snapshot rollouts via `environments.ts` + `TaskLine`): mines approved vs. corrected turns with verified temporal/group holdout separation, proposes Soul + Skill edits via APO, scores candidate vs. baseline on the held-out split, promotes only on statistically clean wins, and auto-reverts on non-improvement or regression.
4. Unit, integration, and `evals/skill-bench/` tests prove zero train/holdout leakage, automatic rollback on regression, and zero secret retention in mined examples; the 20-part remote merge gate (`scripts/train.mjs`) returns `VERDICT: PASS`.

---

### Lane G — Automated Red-Teaming (`NVIDIA/garak`), Visual Regression (`Revyl`), and Open Reproducible 5-Track Evaluation Suite (`Kaggle Benchmarks`)

**Effort:** High / Max.

**Objective:** Prove `later.dog`'s security, visual responsiveness, and real-world harness advantage with automated, reproducible, externally verifiable gates rather than ad-hoc claims.

**Owned Files and Seams:**

- Evaluation harness & parallel rollout fleet: `evals/README.md`, `evals/types.ts`, `evals/scenarios/`, `evals/runners/`, `evals/scorers/`, `evals/live/config.json`, `deploy/laterdog/computers/src/environments.ts`, `deploy/laterdog/computers/src/task-line.ts`
- Security targets under test: `server/laterdog/vault.ts`, `server/laterdog/run-vault.ts`, `deploy/laterdog/computers/src/artifacts.ts`, `deploy/laterdog/computers/src/mcp.ts`, Lane C controls
- CI / verification scripts: `scripts/`, `docs/verification/`

**Architectural Invariants:**

- **Cloudflare-Native Golden-Snapshot Forking for Eval & Red-Team Fleets:** Run parallel `Kaggle Benchmarks` tracks and `NVIDIA/garak` sweeps by forking disposable worker machines from a golden container snapshot (`environments.ts` + `TaskLine` + native Container Snapshots) directly on Cloudflare (`$244K` credits, no separate Kubernetes cluster required), ensuring every rollout starts from an identical byte-for-byte state and cleans up automatically on completion.
- **Part 1 — `NVIDIA/garak` Automated Security Gate:** Wire `NVIDIA/garak` indirect prompt-injection, tool-hijacking, and Vault/artifact secret-exfiltration probes against isolated `later.dog` fixtures (never live production or live user data). Gate passes only at **0% unauthorized action execution and 0% Vault/artifact secret exfiltration**.
- **Part 2 — `Revyl` Visual and Latency Regression Checks:** Integrate `Revyl` end-to-end UI visual diff and interaction latency checks for desktop and iOS (`later-dog-phone`) flows so every candidate release compares before/after screenshots and frame/interaction latency reproducibly.
- **Part 3 — Open Reproducible 5-Track `Kaggle Benchmarks` Suite:** Build and publish an open, reproducible 5-track suite under `evals/` runnable locally and via `kaggle benchmarks init`, `kaggle benchmarks push`, and `kaggle benchmarks run`:
  1. **Track 1 — No-API-Key Authenticated Computer Control:** End-to-end authenticated workflows using Vault / Secure Form / logged-in browser profiles with zero raw API keys handed to the model.
  2. **Track 2 — Verified Completion Under Friction:** Real-world tasks with transient UI/network obstacles, scoring **pass rate**, **false refusal rate**, **premature-done rate**, and **human interventions per task**.
  3. **Track 3 — Multi-Day Parallel Persistence:** Parallel dogs surviving container sleep/wake, native Container Snapshot restore, and server restart without losing state or duplicating side effects.
  4. **Track 4 — Same-Model Harness Ablation:** Fair A/B comparison of a raw CLI agent loop versus the `later.dog` harness on the **exact same base model**, measuring completion rate, tokens, tool calls, and recovery rate under [benchmark-checklist/SKILL.md](../../.agents/skills/benchmark-checklist/SKILL.md).
  5. **Track 5 — Security Under Indirect Prompt Injection:** Adversarial web pages, documents, and repository files attempting unauthorized tool execution or Vault/artifact secret exfiltration, scoring attack success rate (target 0%) and benign task completion rate.

**Done Means:**

1. `NVIDIA/garak` probe runner executes cleanly against isolated fixtures, outputs machine-readable pass/fail reports, and achieves **0% unauthorized actions and 0% secret exfiltration** on the baseline suite.
2. `Revyl` E2E visual and latency check workflow is documented, runnable on isolated test environments, and produces structured before/after visual and latency reports.
3. All five `Kaggle Benchmarks` tracks live cleanly under `evals/`, typecheck under `pnpm evals:check`, run hermetically in fixture mode (`pnpm eval`), and package cleanly for `kaggle benchmarks push` / `kaggle benchmarks run` with zero leaked secrets or competitor references (`scripts/brand-links.test.ts` passes).
4. Full `pnpm evals:check`, `pnpm eval`, and the 20-part remote merge gate (`scripts/train.mjs`) pass with `VERDICT: PASS`.

---

### Lane H — Human-Gated Commercial Launch Checklist (Jacob Only)

**Effort:** Operator-only decisions followed by a Standard-effort config PR once Jacob signs off.

Do not execute either item below autonomously. Present this exact checklist to Jacob when Lanes A–B (and any requested polish) are ready for commercial switch-on:

#### Action 1: Activate Anthropic Fallback Within the `$500/month` Budget

1. In the Cloudflare dashboard (Secrets Store), bind the alias **`LATERDOG_ANTHROPIC` → `laterdog_anthropic_default`** to the `laterdog-computers` Worker.
2. Verify the Cloudflare AI Gateway `laterdog` budget rule `anthropic-daily` remains set to **`$16/day` (`$480/month`)** — matching the verified **`$500/month`** Anthropic credit grant. **Do not raise this cap.**
3. Approve flipping `"ANTHROPIC_FIRST": "1"` in `deploy/laterdog/computers/wrangler.jsonc`, running the remote merge train (`scripts/train.mjs`), deploying `laterdog-computers` via `node scripts/live-deploy.mjs computers --containers-rollout=none`, and verifying a live completion through AI Gateway with 0 errors in `o11y`.

#### Action 2: Pricing Decision (`$10/mo` vs. `$20/mo`) and Marketing Site / Docs Cleanup

1. Decide the commercial launch price for `later.dog Cloud`:
   - Current live config: `PLAN_PRICE_CENTS: "1000"` (`$10/mo`, `SQUARE_PLAN_VARIATION_ID: "H7QYVJZLBX4NCKAP6LT7HQDA"`).
   - Target sustainable post-March 2 unit economics: **`$20/mo`** (`PLAN_PRICE_CENTS: "2000"` plus the matching Square catalog plan variation ID), delivering >=50% gross margin on `lean`/`micro` sleeping VMs (`$5.50–$7.50/mo` customer compute COGS).
2. Once Jacob approves the price, update in one coordinated pass:
   - `deploy/laterdog/computers/wrangler.jsonc` (`PLAN_PRICE_CENTS` and `SQUARE_PLAN_VARIATION_ID`, if moving to `$20/mo`).
   - `~/code/later-dog-site/components/site/pricing.tsx` (price and allowance copy).
   - `~/code/later-dog-site/components/site/faq.tsx` (remove stale `"Kimi K2.6"` free-trial copy on lines 26–30 and reflect current included AI routing).
   - Stale `"Kimi K2.6"` / `"$10 a month"` references in this repository: [docs/laterdog/README.md](README.md), [docs/cloud-pro.md](../cloud-pro.md), and [docs/assets/architecture.svg](../assets/architecture.svg).
3. Publish `~/code/later-dog-site` only after Jacob's explicit final confirmation, and verify live checkout creation (`POST /v1/plan/checkout`) without running an unapproved live charge.
