# An edit forks the engine's own session, November 20

After an edit or a rewind, the next turn used to start a fresh engine session and replay the
kept messages to it as text. That kept the dropped reply out, but the replay was not cached and
the engine lost its own tool calls and results. Now, when it can, later.dog forks the engine's
own session at the end of the last kept turn:

- Claude Code 2.1.316 or newer: `--resume <kept session> --fork-session --session-id <new>
  --resume-session-at <last entry of the kept turn>`.
- Codex: `thread/fork` with `lastTurnId` set to the last kept turn. The fork is used only if the
  thread it returns ends at that turn; otherwise it is dropped and the turn starts a new thread.

A successful engine turn offers where it ended (the Claude chain entry or the Codex turn id).
Its point is saved against the last message in `engine-forks.json` in the data folder only when the same native session's delivery record covers the conversation path. An
unread steer or a teammate result received during the turn prevents a point from claiming that
history. A fork is used only if, walking back from the end of the kept path past activity rows
and digests, the first message the engine would have seen is one a turn ended on. A kept path that ends partway through a
turn, or that has anything the engine never saw after its last turn, gets today's text replay.
That replay is also what a failed fork falls back to, and what an older Claude Code gets.

## Recipe

`pnpm exec vitest run server/rewind-native-fork.e2e.test.ts` runs five fixtures and writes
`.laterdog-evidence/rewind-native-fork/`:

- Claude (`FAKE_CLAUDE_VERSION=2.1.316`, `FAKE_CLAUDE_CHAIN_DIR`): two turns, then the second message
  is edited. The fake engine logs a fork from the old session at the kept turn's last entry. The edited
  turn runs in the new session with the plain edited text (no replay preamble). Its history is the
  kept prompt, reply, `echo hi` call and `hi` result, with nothing of the dropped turn. A follow-up
  resumes the forked session.
- Claude on 2.1.270: no fork; the edited turn gets the text replay with no trace of the dropped turn.
- Codex (`FAKE_CODEX_THREAD_DIR`): `thread/fork` keeps one turn, the edited turn runs on the fork and
  sees only the kept turn, and the follow-up resumes the fork.
- Codex whose fork ignores `lastTurnId` (`FAKE_CODEX_FORK_IGNORES_TURN=1`): the fork comes back with
  both turns, later.dog drops it, and the edited turn starts a new thread with the text replay.
- Claude with a steer held before native input acknowledgement: the first turn finishes, but the
  steer remains unread and absent from native input. No fork point is saved across that message.

The driver tests also feed the captured Claude Code 2.1.316 missing-session error result to a
fork attempt. It rebuilds once with the kept text and the current message, rather than ending the
turn as a failure. The existing stderr and ordinary resume refusal tests remain in place.

## Real Claude Code 2.1.316, no account

The installed CLI was run against a local stand-in for the Messages API (throwaway config folder,
a dummy key the stand-in ignores). Two turns, `KEEP_REQUEST` then `ABANDONED_REQUEST`, then a fork
at the first turn's assistant `uuid` from stream-json, with `REPLACEMENT_REQUEST`. The request the
fork sent held `KEEP_REQUEST`, `KEEP_REPLY` and `REPLACEMENT_REQUEST`, nothing of the dropped
turn, under the new session id. Its first two messages and system prompt were byte-identical to
the original session's second request, with a `cache_control` mark, so the kept part is a cache
prefix. The stand-in does not cache, so no cache hit was measured.

## Limits

- No live engine account was used; Codex was checked only against the fake app-server.
- Where a Claude turn runs decides whether it forks. A dog the home may run on the home keeps a
  forked turn there, since the session it forks is the home's. A turn that must run on the dog's
  cloud computer (a Cloud home set to run engines on computers) gets the text replay instead: the
  computer receives the chat's own session, not the one to fork, so a fork there could not start.
  `server/drivers/claude-remote-engine.test.ts` covers both. Codex forks through the app-server the
  turn runs on and falls back to a new thread when that fork does not end at the kept turn.
- Fork points from before this change do not exist, so the first edit in an older chat still replays.
