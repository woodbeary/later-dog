# Conversation context compaction

Long direct conversations can summarize older exchanges before the next turn.
The full transcript, its branches and attachments are retained. The new session
gets a bounded summary plus recent exchanges; later turns resume that session.
A visible, expandable note explains what was summarized, even with tool chips off.

## Exercise the real path

```sh
pnpm exec vitest run server/context-compaction.e2e.test.ts
pnpm exec vitest run server/context-rebuild.test.ts server/compaction-summary.test.ts server/context-budget.test.ts server/delta-context.e2e.test.ts
pnpm exec vitest run server/store.test.ts server/config.test.ts src/components/DigestChip.test.ts
pnpm test:packaged-server
```

The API fixture launches the shared isolated server and fake engine. It uses
`control-laterdog` for create, send, wait, edit and Stop. Its new manual operation is
`POST /api/bots/:id/compact` with `{ "threadId": "owned-thread-id" }`; this uses
normal turn admission, returns 202, and completes through that thread's ordinary
busy/idle state. The route accepts no agent-written summary or file path.
There is not yet a dedicated manual-compaction button in the app.

Evidence covers:

- Automatic compaction keeps the two latest exchanges and the incoming request.
- A completed turn retains the driver's latest-prompt measurement, separately from summed input tokens.
- Claude compaction leaves headroom before the selected account's numeric native threshold, including after a previous compaction; `auto` and `off` do not invent a numeric native limit.
- Manual compaction executes no additional agent turn and retains the original messages.
- A repeated request at the same compacted tip is a no-op.
- Restart before the next send retains the summary and replaces the native session once.
- A later send keeps that replacement session instead of injecting the summary again.
- Editing an old message replays its selected branch, not the abandoned summary.
- Stop aborts a hanging helper without a late record; a new send still works.
- Private session bookkeeping stays off the task wire shape; stored summaries redact secrets.

Each API fixture retains exact requests, waits and bounded transcripts in
`<server-log>.context.json`, prints that location, and closes its exact child and
temporary home. No live account, computer or user workspace is touched.

## Claude Code and Codex compact for themselves

From the second harness pass, later.dog does not fold a Claude Code or Codex
chat on a threshold. The engine compacts at its own default and keeps its
session; later.dog summarises the older part only when it must start a new
session that cannot replay the whole chat (an account switch, an engine switch,
an edit to an older message). The rules below apply to other engines, and to
Claude and Codex when `context.harnessCompaction` is `false`.

A chat stays with later.dog's fold when the engine gives no sign it will
compact it (`engineWillCompact`): Claude Code with `DISABLE_AUTO_COMPACT` or
`DISABLE_COMPACT` in its environment, or with the person's own settings
inherited and `autoCompactEnabled: false`; Codex on a company install or on a
model its catalog does not list.

When the engine refuses a saved session mid-turn (a session file lost in a
restore, a corrupt session), the rebuilt session still gets a summary of every
message that no longer fits: Claude Code's own summary from its last compaction
(the `PostCompact` hook's `compact_summary`, from 2.1.316, kept per chat in
`engine-summaries.json` with mode 0600), plus excerpts of the person's oldest
and newest dropped messages made without a model call. Codex hands back no
summary text, so its rebuilds get the excerpts alone.

The `PostCompact` hook is named only in the per-run settings file later.dog
passes with `--settings` from a private temporary folder; the person's own
settings files are not written. The hook runs later.dog's own helper
(`server/hooks/laterdog-hook.ts`) with the home's address and token file on its
command line, posts only to 127.0.0.1, gives up within 4 seconds and always
exits 0 with no output. The stored summary is capped at 6,000 bytes per chat
and 500 chats, has secrets redacted, and is forgotten when its chat or dog is
deleted. The home logs `[compaction] engine summary received chat=<id>
bytes=<n>` when one arrives. Not yet proven on a real engine: that Claude Code
runs these hooks alongside the person's own, and that a slow or failing hook
never holds up its compaction. The fake engine cannot show either.

The engine's stream decides whether a chat itself is compacting. The compaction
row and the "Compacting the conversation" work line open only when the stream
says `status: compacting` for the chat's own session. The hooks add the trigger
and the digests re-sent to a compaction the stream announced, until ten seconds
after the stream says it ended. A helper that compacts its own context fires
the same three hooks with the chat's session id while the stream stays silent,
so nothing is shown, the helper is handed none of the chat's digests
(`ignored: unannounced-compaction`), and its summary is refused
(`reason=not-compacting`). An engine that names the helper in those hooks
(`agent_id`) is answered `ignored: helper-compaction` at once.

Seen on real engines on 2026-12-17, each made to compact early
(`CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=40`)
while one helper read five 36 KB files: Claude Code 2.1.316 names the helper in
its tool hooks and not in `PreCompact`, `SessionStart` or `PostCompact`;
2.1.347 names it in all of them. With 2.1.316's three compaction hooks sent to
a fixture's `/api/internal/hook`, three helper compactions left no row and no
work line. When the chat's own session compacted, the stream said
`status: compacting` 50 ms before its `PreCompact` hook started.

```sh
pnpm exec vitest run server/laterdog/native-compaction.test.ts server/laterdog/native-compaction.e2e.test.ts
pnpm exec vitest run server/laterdog/rebuild-summary.test.ts server/laterdog/engine-summaries.test.ts server/laterdog/cache-lifetime.test.ts
```

## Codex while a chat is idle

With `features.codexIdleCompaction` set to `true` in config.json (off unless it
is exactly `true`; no restart), a nearly full idle Codex chat is summarised like
a Claude one. A chat Codex compacts for itself has its resting engine sent
`thread/compact/start` for its own session, and later.dog waits for the
`contextCompaction` item and the end of that turn. A chat that stays with
later.dog's fold (above) is folded by later.dog. With the switch off neither
happens.

The method is in the protocol of the Codex versions read on 2026-12-23: the
types generated by 0.154.0 and 0.167.2, and the source of 0.154.0 and 0.163.0.

- No resting engine for the chat, or one that is working: skipped, nothing sent.
- Stop, a new message or 10 minutes: the summary turn is interrupted
  (`turn/interrupt`). An engine that confirms it stopped stays warm; one that
  does not within 5 seconds is closed, and the next message starts a new one.
- A new message is first offered to the busy engine, which stops the summary;
  the message is queued and sent once it has stopped. A message the person chose
  to send after the turn waits for the summary, as does one that arrives before
  the summary is requested.
- After Stop or a new message the chat shows "Skipped compacting the
  conversation". A summary that fails or runs out of time says it could not
  compact.
- Tokens the engine reports for a summary are booked however it ends.
- A resting engine stays 10 minutes by default (no idle limit on a home that
  watches its memory), longer than the 4 minutes before a summary is due. With
  `LATERDOG_CODEX_SESSION_IDLE_MS` under that, there is nothing left to ask.

```sh
pnpm exec vitest run server/laterdog/codex-idle-compaction.test.ts server/laterdog/codex-idle-compaction.e2e.test.ts
```

Not yet proven on a real Codex chat: that the engine takes the request on a
resumed session, what the post-summary token count looks like, and how long an
interrupt takes. The fake app server cannot show any of these.

A Codex tool server that does not start now adds the activity line a Claude one
does, `MCP server <name>: failed` (or `needs-auth` when Codex asks for a new
sign-in), from `mcpServer/startupStatus/updated`. A warm engine repeats it on
each turn that runs without the server. This has no switch.

## Bounds and limitations

`context` settings in config.json are optional. `harnessCompaction: false`
puts Claude and Codex back on later.dog's fold, `autoCompact: false` disables
automatic folding, `compactAt` is a fraction below 1 or a token count, and
`rebuildBytes` controls replay size (default 24,000 bytes). Context-only settings
do not reload provider processes. The default threshold is 80% of the known
model window; a real latest-prompt measurement wins over a transcript estimate.
Summed input tokens across tool rounds are never treated as context size.
For Claude, the threshold and post-compaction regrowth floor also leave 10%
headroom below the selected account's numeric native-compaction setting.
That account's setting takes precedence over the inherited launch environment.
Native `auto`/`off` settings supply no known numeric bound; other engines keep
their own model-window threshold. The native CLI setting itself is unchanged.

Claude Code 2.1.311 and later launch with `--autocompact 280000`. Claude Code
takes the smaller of that number and the model's own window, then compacts about
33K tokens below it: a dog on a model with a native 1M window compacts at about
247K instead of 967K, which keeps every request of a long chat far smaller, and a
model with a 200K window keeps compacting where it did. Older Claude Code and
hosted company accounts keep `--autocompact 200000`. `LATERDOG_CLAUDE_AUTOCOMPACT`
in an account's environment replaces either default with `auto` (the whole window
the engine tunes for the model), `off` or a token count from 100,000 to 1,000,000.

The selected account's tool-free helper can produce a historical summary, with
a 20-second timeout and source-labelled fallback when unavailable. Summaries
are capped at 6,000 bytes and retain recent source corrections. The helper may
incur provider usage; its one-shot cost is not separately reported by the current
provider interface. Summaries are not verified facts and can omit details.

This slice covers direct threads. It does not add channel compaction, change
provider-native compaction, prove live-model summary quality, or ship native
iOS/Android compaction controls. The renderer test checks note markup and escaping,
not a real browser click. Native mobile indicators remain separate PR work.

## The engine's own compaction

Claude also compacts its own session when it nears its native limit. That shows
live as one activity row in the turn that caused it: "Compacting the conversation"
while it runs, which is also the working line, then "Compacted the conversation in
42 seconds" with the tokens before and after and how many digests were re-sent, or
"Couldn't compact the conversation" with the engine's reason, secrets redacted.

```sh
pnpm exec vitest run server/laterdog/compaction-live.test.ts server/drivers/claude-compaction.test.ts server/thread-events.test.ts
pnpm exec vitest run server/drivers/claude.test.ts -t "compacting"
pnpm exec vitest run server/hooks.e2e.test.ts -t "compaction"
```

The engine's stream (the repeating `compacting` status, its result and the
boundary with token counts) and its `PreCompact` and `SessionStart` hooks report
the same compaction; whichever arrives first opens the row and the rest fill it
in, in either order. A compaction skipped before it started adds no row. A row
still open when the server stops is closed as stopped on the next start, from
`compactions-open.json` in the data folder (mode 0600). Rows carry the request
they belong to and stay out of restart pickups, status lines, digests and the
memory log. The stream shapes match Claude CLI 2.1.301. Codex reports a `contextCompaction`
item, which opens and closes the same row without token counts; other engines
report nothing new.
