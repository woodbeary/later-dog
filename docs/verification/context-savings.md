# Less text for heavy reading

Two switches in `config.json`, each on only when set to `true`:

- `features.lightSummaries`: a history summary is first written by a model one
  tier below the dog's own, on the same account. If that fails, is at its limit
  or answers with something unusable, the dog's own model writes it. Each call
  is booked in the usage ledger under the model that ran it. It applies to
  Claude accounts that are neither company-managed nor a custom endpoint, and to
  dogs above the smallest tier. Each of the two attempts has its own 30 seconds,
  so a failing pair can hold a turn for 60 seconds instead of 30.
- `features.pointerBriefs`: where a new session is given the chat as text, long
  older messages become short notes with their message id, and messages that no
  longer fit are listed by id, so the dog can open one with `session_read`. Text
  `session_read` cannot give back whole gets a saved result for
  `tool_result_read` (at most four, one hour). It applies to direct chats whose
  dog has both tools, on engines that do not replay history themselves.

Always on:

- Saved tool results survive a restart ([tool-results.md](tool-results.md)).
- Where text is shortened, the diagnostics journal gets `context.shortened` with
  `at` (`agent-result`, `tool-gate`, `rebuild` or `summary`) and the character
  counts before and after. No content.

## Checks

```sh
pnpm exec vitest run --no-file-parallelism server/tool-results.test.ts server/tool-results-restart.test.ts server/laterdog/pointer-brief.test.ts server/laterdog/history-summary.test.ts server/laterdog/helper-model.test.ts server/mcp-gate.test.ts server/config.test.ts scripts/context-savings-measure.test.ts
pnpm exec vitest run --no-file-parallelism server/tool-results.e2e.test.ts server/laterdog/move-summary.e2e.test.ts
```

The end-to-end tests use isolated fixtures with a fake engine.

## Measure

```sh
node --experimental-strip-types scripts/context-savings-measure.ts
```

Invented conversations and tool results in `scripts/context-savings/fixtures.json`,
run through the same functions the server calls. No model is involved. The
character counts are computed, not timed, and five runs on an Apple M1 gave the
same output. The counts are **measured** on these fixtures; the token figures
below are **ballpark** (characters / 4), and nothing here is a live-model result.

New-session replay, today's against the pointer brief:

| fixture | tokens before | tokens after | tokens to open what was needed | facts | in prompt before | in prompt after | behind a handle | unreachable |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| short chat | 24 | 24 | 0 | 2 | 2 | 2 | 0 | none |
| site move | 5034 | 2296 | 0 | 7 | 5 | 7 | 0 | none |
| long reports | 4248 | 1467 | 8258 | 4 | 2 | 0 | 4 | none |
| one huge paste | 4955 | 197 | 4935 | 2 | 2 | 1 | 1 | none |

A large agents tool result, the whole text against the preview and its handle
(the preview is how results are already shortened; what is new is that the
handle still opens after a restart):

| fixture | tokens before | tokens after | tokens to open what was needed | facts | in prompt before | in prompt after | behind a handle | unreachable |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| roster with the fact near the end (opened after a restart) | 9583 | 4086 | 9583 | 1 | 1 | 0 | 1 | none |
| report past what is kept (opened after a restart) | 51059 | 4091 | 0 | 1 | 1 | 0 | 0 | exit code 77 at shutdown |

What the numbers say: the prompt gets smaller, and a dog that needs a detail now
has to fetch it. Where it needs many details from long messages, the brief plus
the reads costs more than the replay did (`long reports`: 1467 + 8258 against
4248). Whether that trade pays depends on how often a dog needs those details.

## Not shown here

- No live model. Whether a real model opens a handle when it should, and whether
  a lighter model's summaries are good enough, is not measured.
- "Behind a handle" means a handle in the brief returns the fact, not that a
  model would ask for it.
- A shortening inside a tool gate that runs on a dog's own computer is written
  on that computer, not in the server's journal.
- Group chats keep their replay as it was.
