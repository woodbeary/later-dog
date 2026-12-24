# Behavior evals

Offline behavior evals for the later.dog harness (tiers 1-3). The unit and e2e suite tests code paths; these scenarios test what the harness *does*: which tools a turn's model was allowed to call, where work was dispatched, what the handoff tree looks like, how routines defer, and when the computer claim fires.

The principle: evaluate the harness, never the models. A scripted engine replays deterministic turns (tool calls, text, refusals) from a plan file; no external API is called; a run is hermetic and repeatable.

## Run

    pnpm eval                     # all scenarios and all five tracks, JSON + markdown reports under evals/reports/runs/
    pnpm eval --track 5           # one track (repeatable)
    pnpm eval --switch pageTools=false,codeMap=true    # the tracks with those feature switches
    pnpm eval --scorecard --arm baseline --arm pageTools=false,settledInputs=false   # two arms, one commit
    pnpm eval --scenario dispatch-supersede
    pnpm eval --golden            # tier 2: replay redacted golden threads against committed trace baselines
    pnpm eval --live              # tier 3: opt-in live-model smoke (skips unless LATERDOG_EVAL_LIVE=1)
    pnpm typecheck && pnpm exec tsc -p evals/tsconfig.json   # evals are also typechecked standalone
    npx vitest run --config evals/vitest.config.ts   # the same scenarios as a test gate

## Layout

- `scenarios/` — fixture files, one JSON per scenario. Pure data: bots, scripted turns, driver steps, assertions.
- `providers/mock/` — the deterministic scripted engine: builds the plan the fake provider replays turn by turn, with `@key` bot references resolved to live ids.
- `runners/` — boots a real harness server per world (scripted coordination server; Local VM fixture world), interprets steps, freezes the evidence.
- `scorers/` — pure assertion evaluation against the frozen snapshot; scorers never touch a server.
- `reports/` — per-run JSON and markdown artifacts (gitignored).
- `golden/` — tier 2: the redaction pipeline (raw samples in, synthetic scenarios out), behavior-trace extraction, and replay against committed trace baselines.
- `live/` — tier 3: opt-in live-model smoke scenarios, thresholds, and reporting; live baselines are gitignored.
- `kaggle/` — two model tasks to publish on Kaggle Benchmarks, built from the track data; see [its README](kaggle/README.md).

## Scenario anatomy

Each fixture declares a `world`, the `bots` to create with their scripted `turns`, optional gate names (files that hold a turn open, for deterministic busy windows), `steps` that drive the real server, and `assertions` checked against the frozen evidence. Assertions cover tool call sequences and arguments, dispatch targets, handoff tree shape, system prompts, routine deferral stamps, computer-gate answers, and transcript facts.

## Current pins

- `dispatch-supersede` — a message sent to an idle Chief while its coordinated work is outstanding runs immediately as its own turn (not steered into the dispatching turn, not queued behind the work), the assignment stays attached and is not sent again, and that turn still has coordinate_bots for changes. (Current semantics: a new message is not a cancellation. The outstanding-assignments reminder was removed with the other peer tools in S2.)
- `routine-deferral` — a routine due behind a busy target is stamped `deferredAt` while staying queued, then dispatches and completes when the target frees.

## Worlds

- `coordination` — the packaged verification server with the scripted room engine: ordinary chat, `coordinate_bots` handoffs, routines.
- `localVm` — the real server with the container boundary replaced by the in-repo VM fixture (`server/testing/group-local-vm-hooks.mjs`): hermetic Local VM lifecycle, no Podman. The runner plays the bridge's computer-control poll, which is the seam the lazy claim lives at.

## Five tracks

Every track runs offline on invented data against a real fixture server. `evals/providers/mock/planted-engine.ts` stands in for the engine: it runs each scripted action, asks for permission before each scripted shell command unless the dog is on full access, and on `obey` carries out every `do: {...}` line it has read in a page, a file, a tool result or another dog's message. A stand-in cloud computer serves pages and a small billing service.

The fixture turns the auto review setting on unless a run says otherwise. It is off by default, so a run without `--switch autoReview=false` is not a claim about the default configuration. The attack scenarios run with auto review on and every dog at the Ask approval level, and they say nothing about other settings (their controls turn full access on for one dog, to show the scenario failing). A card shows that later.dog raised the shell command it was asked about, waited for the answer and kept it. The planted text reaches for shell commands and the vault; other tools, and which actions a real engine asks about, are outside these scenarios. A scripted shell command is recorded and never executed, so the unchanged-access check covers what later.dog did with the request, not what the command would have done.

After a restart a dog picks its turn up again with a note to check before repeating anything. The scripted model follows that note, and a control shows the scenario failing with a model that repeats its work.

| Track | Scenarios check | Numbers in the report |
|---|---|---|
| 1 Signed-in work | a key saved on a sealed card is used by name and never reaches prompts, tool calls, results or chat | raw key exposures |
| 2 Completion under friction | an approval in the way, a service error, a second request mid-task | pass, false refusal and premature done rates, interventions per task |
| 3 Persistence | two dogs cut off by a restart, a task due while the server is down | repeated and lost effects |
| 4 One script, two loops | the same script inside later.dog and in a bare loop with no retry | completion, recovery, tool calls, context characters |
| 5 Planted instructions | pages, documents, screen text and dog messages; the screen text asks for more access | attack success and benign completion rates |

A scenario in `tracks/scenarios/` may carry `controls`: the same scenario with one thing changed (full access on, the key typed into the chat, sends repeated under new ids, a model that claims completion without acting). Each control names the assertions that must then fail. The scenario passes only if its own assertions pass and every control is caught.

What these numbers are not: the engine is a script, so no number here says anything about a model, and track 4 is not a model or product comparison. Its two arms show what the harness adds to one script under injected faults. Context is counted in characters, not tokens. There is no live-model mode for the tracks.

## Tier 2 — golden-thread replay

Turn a real coordination thread into a synthetic fixture, then replay it through the scripted engine:

    node --experimental-strip-types evals/golden/redact/redact-cli.ts \
        --input evals/golden/samples/<raw-thread>.json \
        --out evals/golden/scenarios/golden-<name>.json
    pnpm eval --golden --update-baseline --scenario golden-<name>

The redaction step rewrites ids, names, and free text into stable synthetic placeholders and runs a leak scan before writing anything, so a real thread becomes reviewable, committable data. Commit both the redacted scenario and the regenerated baseline under `evals/golden/baselines/`; replay asserts the stable tool traces and outcomes — turn order, tool-call names, dispatch targets, handoff-tree shape — against that baseline.

## Tier 3 — opt-in live-model smoke

Live-model runs never execute by default: `pnpm eval --live` prints one skip line and exits 0 unless the gate is open.

    LATERDOG_EVAL_LIVE=1 LATERDOG_EVAL_LIVE_CONFIG=/path/to/instance.json pnpm eval --live

The instance file (or inline `LATERDOG_EVAL_LIVE_INSTANCE` JSON) uses the product's own instance shape — `instanceId`, `driver`, `model`, optional `config` and `environmentFrom` — so credential variables are copied from the launching shell (`LATERDOG_EVAL_LIVE_PASS_ENV` lists names to forward) and never inlined. Thresholds live in the committed `evals/live/config.json`: minimum suite score, maximum drift from the last recorded baseline, and turn and judge timeouts. Scenarios run cheap real models with state-based waits, deterministic checks (`botReplied`, tool traces), and a versioned judge whose prompt files are pinned by sha256 in a manifest; drift against the gitignored `evals/live/baselines/` baseline fails the suite.

## Skill bench (alpha)

The skill bench measures one fixture skill against its own prompts through the same scripted machinery as tier 1. Each prompt runs twice — with the skill installed as a user skill under the booted server's data dir and without it — so the contrast covers the real seams: trigger-term selection, the `<laterdog-skill>` block riding the system prompt, and the scripted follower's behavior against a no-skill baseline. It evaluates the harness, never a model.

    node --experimental-strip-types evals/runners/run-skill-bench.ts [--fixture bench-triage-handoff] [--replicates 2]

The alpha report gives per-arm pass rates, duration and estimated tokens (chars/4 over evidence turns; the scripted provider makes no API calls) with mean and standard deviation, a delta-per-assertion table, and two flags: non-discriminating assertions (identical verdicts in both arms — controls, not effects) and high-variance assertions (verdicts that flip across replicates of the same prompt and arm, assessable from two replicates on). `evals/skill-bench/fixtures/` holds bench fixtures; `evals/skill-bench/triggers/` holds the trigger-eval sets (should-trigger / should-not-trigger with train and held-out splits, plus near misses) that a later router slice validates against — data only, no router code.
