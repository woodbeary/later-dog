# Diagnostics

later.dog keeps a record of the decisions it makes and of the moments that go wrong, so a problem can be read from
the record instead of reproduced. The home writes it, the phone and the desktop add their own traces to it, and only
the owner can read it.

## Read it

`pnpm dev:connect` once pairs these dev tools with your home. Then:

```bash
pnpm diagnostics
```

What went wrong in the last day: every entry except timings, newest first.

```bash
pnpm diagnostics --kind account. --since 3d
```

Every account check, bench, switch and recovery of the last three days.

```bash
pnpm diagnostics timings --since 7d
```

Where reply time goes: first shown (when the apps got the reply) and its four steps, message to prompt sent, prompt
sent to model answered, model answered to first text and first text to first shown, for all replies, for warm and
cold engines and per model and Thinking setting; then each step of starting a reply.

```bash
pnpm diagnostics pushes --since 3d
```

Every phone ping the home decided on: counts by outcome and reason, the push service's receipt problems, and the
latest decisions.

```bash
pnpm diagnostics checks --since 24h
```

Whether the home is healthy, one line a check with the entries behind it, and exit code 1 when any check fails.
Run it after every release and before saying something works. `--json` prints the checks, `--since` widens the
window (the last day by default). `checkReport(entries, now)` in `scripts/home-checks.mjs` is the whole rule set.

| Check | Fails when |
| --- | --- |
| `pings` | any `push.decision` is `no-device` or `failed`, or the phone's latest `phone.pings` says it gets no pings and no `push.device` confirmed the later.dog app after it |
| `turns` | any `turn.failed` |
| `freezes` | a `timing.loop-held` of 1 s or more while a turn starts, or 20 or more of 1 s or more in one day |
| `sign-ins` | an account fails its `account.sign-in-checked` three times in a row (it still names one that recovered) |
| `left running` | a `computer.left-running` is more than a day old; the journal records when processes were left, not when they stopped, so a one-day window can only pass |
| `nudges` | never: it reports how often the person sent "well?" or "continue" (`nudge`), and says so when there are no entries rather than printing zero |
| `folders` | a dog's folder answered again only after 10 min or more (`folder.answers`), stopped being rechecked after 10 min out (`folder.unwatched`), or has not answered for 10 min with no answer recorded (`folder.trouble`) |
| `reply speed` | from `timing.reply`: message to prompt sent is over 0.5 s at the median of 10 or more replies, a reply started a cold engine on a chat whose last reply ended under 10 min before (it says when the home restarted in between), or an engine restarted because its prompt changed (`restart` starts `changed` and names `system`). It reports the model's own time, engine ready to model answered, without judging it, and says "too few replies to judge" under 10 replies with marks |

The freezes line comes from Dec 7 and 8 on a live home: holds of 1 s or more came 11 and 14 times a day with no turn
starting, and once a day while one started (2.2 s and 4.8 s). Under a second nobody is waiting on anything; a second
or more while a turn starts is a reply that visibly stalls, and 20 a day sits above the ordinary days so the check
catches a change rather than the usual.

```bash
pnpm diagnostics --since 30d --count cause
```

How often each cause came up in a month. `--count kind` tallies kinds, `--count botId` tallies dogs and `--count <field>` tallies any field;
`--all` reads every entry in the window instead of the newest hundred.

```bash
pnpm diagnostics log --contains heloc --since 2h
```

The home's own server log, and `pnpm diagnostics health` for its health log. `--json` prints what the home answered,
`--thread <id>` narrows to one chat, `--via http://127.0.0.1:8999` reads through a running home proxy instead of the
saved session, and `pnpm diagnostics --help` lists the rest.

## One dog's whole story

```sh
pnpm forensics heloc --since 2d --via http://127.0.0.1:8999
```

Starts here when a person says a dog "had issues". It reads every chat of the dog active in the window and lays
on one UTC timeline what the person and the dog said, the notices, every failed tool step and every step slower
than two minutes (with who ran it, the dog or a helper, and what came back), the home's diagnostics and log lines
for the dog, and the box journal: each start and stop of the person's box, each save, failed save and restore of
the dog's home with the copy's date and size. The head lists the dog's saved copies on the box. The Cloudflare
part signs in with wrangler's own sign-in; `--no-cloud` skips it, and a part it cannot read is named on a
`not read:` line instead of being left out silently.

## Where to look first

| What happened | Look at |
| --- | --- |
| A dog switched accounts, or says an account needs signing in | `--kind account.` |
| A command failed because the working folder was busy | `--kind folder.`, then `--kind job.` for what held it |
| Replies feel slow | `timings`, then `--kind timing. --thread <id>` for one chat |
| The home stopped answering for a moment | `timings --kind timing.loop-held --count during` |
| Something on the desktop broke or went blank | `--kind desktop.error` |
| A link or server a dog shared stopped working | `--kind computer.left-running --thread <id>`, then `--kind job.` for its runs |
| One turn failed | `--kind turn.failed`, then `/api/threads/<id>/events` and `/api/threads/<id>/runs`, then `log --contains <first 8 of the thread id>` |
| The home restarted or ran out of room | `health`, then `timings --kind timing.server-start` |
| The person keeps asking "well?" or "continue" | `--kind nudge --since 7d --count botId`, then `--kind nudge --thread <id>` for how long each dog was quiet |
| A dog finished but no ping reached the phone | `checks`, then `pushes`, then `--kind push. --thread <id>` |
| The phone app crashed | `/api/phone/crashes` |
| The phone felt slow | `/api/phone/perf` |
| A dog's files on its cloud box are missing or older than they should be | `pnpm forensics <dog>`: the box journal shows which saved copy came back, and when the box last stopped |
| A Worker misbehaved | Workers Observability for that Worker in the Cloudflare dashboard |

## What the kinds mean

- `account.benched`, `account.recovered`, `account.switched`, `account.signed-in-again`, `account.needs-setup`,
  `account.sign-in-checked`, `account.retried-same`: what the home decided about an AI account and why. `cause` is one of
  `usage-limit`, `refresh-lock-busy`, `token-revoked`, `sign-in-rejected` or `sign-in-missing`; `errorClass` is the
  short class of the error that led there. The account keeper notes a sign-in check when it finds an account in a
  new state (and once for each account after the home starts) and each time it runs a renewal; checks that find
  nothing new are left out.
- `folder.trouble`, `folder.answers`, `folder.unwatched`: the mount guard's view of a dog's folder. `trouble` when it
  first stops answering (`trouble` is down, busy or waking, `detail` the call that failed), `answers` when it answers
  again (`downSeconds`, `tries`), `unwatched` when the guard stops rechecking because the dog's computer is asleep or
  gone (`downSeconds` so far, `computer`). On Dec 7 Interpreter's folder was out of reach this way and nothing in the
  journal said so.
- `folder.busy`: a command gave up waiting for a working folder's checkout lock, with who held it (`holderProgram`,
  `holderPid`, `holderAction`, `holderSince`, `heldMinutes`). `folder.held-long`: the same, noted once per holder when
  the lock has been held for more than ten minutes while others wait.
- `push.decision`: what happened to one ping, with its `pushKind`, `turnId` when a turn sent it, and `outcome`:
  `sent` or `partly-sent` (with the push service's `tickets`), `failed` (with its `error`), `no-device` (no phone has
  registered the later.dog app), `held` (the same approval was pushed recently, or the ping was folded into another
  dog's), `not-worthy` (`why` is `full-access-approval` or `helper-dog`; the ping still shows in the app) or
  `built-null` (`why` is `notifications-off` or `nothing-to-say`). `push.receipt`: the push service's later answer for
  a sent ticket when it was a refusal, or `lookup-failed` when the receipts could not be read; a phone the service says
  no longer has the app is dropped. `push.device`: a phone registering, unregistering or being forgotten. A repeat
  registration that changes nothing writes no entry; a registration the request turned away has `kept=false`,
  `why` and `got`, the shape of what was sent (length and prefix, never the token). Every sent ping carries `ping`,
  a short id, in its `push.decision` and in the ping's own data, so the phone's report of that ping matches it.
- `phone.pings` (from the phone): its ping state when it changes, with the iOS `permission`, `switchedOff`, the
  `status` words it shows, the `reason`, its `phone` (token tail) and what the home answered (`homeApp`,
  `getsPings`). `push.arrived` and `push.opened` (from the phone): a ping that woke the app or was tapped, with its
  `ping` id and `pushKind`. iOS does not always wake the app, so a missing `push.arrived` is not proof of a lost ping.
- `job.started`, `job.finished`: a background job on a dog's computer, with its program, `how` it ended, `exitCode`
  and how long it ran.
- `computer.left-running`: a command on a dog's cloud computer returned and left processes running. `via` is `exec`
  when a plain command left them outside any run, so nothing keeps the computer awake for them and they stop when it
  sleeps after its idle minutes (10, or 5 on a trial); `via` is `run` when a run finished and left them behind. With
  `computer`, `count`, the process `names`, the start of the `command` and, for a run, its `runId`. When a link a dog
  shared from such a command stops answering, check first whether that computer has slept since.
- `live.push` (only with `features.liveStatus`, off by default): one line for each batch of lock screen status pushes.
  `event` is `start`, `update` or `end`, with `phones`, how many Apple accepted (`sent`), the `priority` and any
  `error`. An `end` Apple did not accept is sent again after 5 s, 30 s, 2 and 10 minutes. The home sends them only with an Apple push key in `LATERDOG_APNS_KEY`, `LATERDOG_APNS_KEY_ID` and
  `LATERDOG_APNS_TEAM_ID` (a Cloud home gets them from the home Worker's `APNS_KEY`, `APNS_KEY_ID` and `APNS_TEAM_ID`
  secrets, and only for the accounts in `APNS_ACCOUNTS`); without one it says so once in its log and sends nothing.
- `computer.click-target` (on by default; `features.clickWatch: false` turns it off): one line for each pixel click that
  ran on a cloud computer or a dog's screen. It compares a 64 by 32 patch at the target with the raw screen kept when
  the dog was last sent a full picture, one file for the dog in the computer's `/tmp`. `verdict` is `same`; `caret`
  (only a thin bar differs); `restless` (only what was already moving at that picture differs); `tick` (what differs is
  at most 20 by 20 pixels, or at most 48 by 16 in the top or bottom 32 pixels of the screen: a clock or a counter);
  `changed`; or `no-look` (no picture to compare with, a person has used the computer since, or the check did not
  answer). With the guard or `features.keyWatch` on, `window` is `true` when another window has come to the front over
  that point, which is `changed` however it looks. `share` is the part of the patch that differs, `shiftY` how far up (negative) or down the old patch was
  found, up to 200 screen pixels, `ageS` the age of the picture, `inputs` what was sent since it and `ms` what the check
  added. No pixels leave the computer.
- `computer.key-target` (off unless `features.keyWatch` is exactly `true` and the line above is on, or the guard below
  is on): the same for `type_text` and `key_press`, named in `tool`. The check runs before the key is sent and adds
  its `ms` to it, so with both switches off keys are sent as they are. `features.keyWatch` checks only the first input
  after a picture: what follows would read the dog's own change.
  Keys have no point, so the whole screen is compared: `window` says another window is in front, `share` is the part of
  the screen that changed beyond what was already moving, and `verdict` is `same`, `caret`, `restless`, `small` (under
  a twentieth of the screen), `changed` (more, or another window in front) or `no-look`.
- The click guard (`features.clickGuard`, off unless it is exactly `true`): a click whose line would say `changed`, or
  keys typed at a `changed` screen, are not sent. The dog is told so in plain words and given the screen as it is now,
  unless a person has the controls by then, and a `run_actions` run stops at that step. Both lines then carry `guard`: `refused`; `passed`; or why it could not
  refuse: `no-look` (nothing to compare with yet), `own-input` (the dog has acted since its picture and no person has,
  so the change may be its own) or `repeat` (two refusals with no click or key sent between them and no person using
  the computer, so the next one goes through). A `run_actions` run takes no picture between its steps, so once one of
  its inputs has been sent the later ones are `own-input`: a dialog that opens in the middle of a run still gets them.
  With the guard on the computer holds the last four raw screens in its `/tmp`, so a picture the dog was never shown, or one another
  conversation took, does not replace the one an input is compared with. The input is sent
  whenever the check cannot run. With the guard on, a person using the computer since the picture does not turn a line
  into `no-look`, and `desktop_read`, `page_read` and `page_text` count as the dog looking. Drags, scrolls, pointer
  moves, the page tools and filling a secure field are not guarded. A change no larger than a tick goes through, so a
  ticked box or one changed digit does too. A larger clock, or motion that starts after the picture, counts as a change
  and can be refused. How often it refuses when it should not takes days of real use to know.
- `nudge`: the person sent a short ask for news ("well?", "any update?") or to carry on ("continue", "keep going").
  `ask` is `status` or `continue`, `words` what they typed, `quietMs` how long the dog had said nothing,
  `sinceAskMs` how long since their previous message, `dogAsked` whether the dog had just asked them a question,
  `turnRunning` and `helpersRunning` what was still at work, and `groupId` for a group chat. Many nudges with a long
  `quietMs` and no `dogAsked` mean a dog that goes quiet while it works.
- `turn.failed`: a reply that ended in an error, with the account, model, `stopReason`, `errorClass`, how long it ran,
  when its first output came and how many tools it called. Finished and stopped replies are in `timing.reply`. When
  the engine stopped before its result and its output named nothing known, `errorClass` is `exit_<code>`: `exit_null`
  means something outside ended it (a signal, a lost engine machine), `exit_137` that it was killed, often for memory;
  the home's log line for the chat (`log --contains <first 8 of the thread id>`) has the engine's last words.
- `chat.send-landing`: only from app versions before December 9, 2026, which held a sent message under the header:
  how far off it ended or that its row never appeared, with the trace of the hold.
- `stuck.check` (only with `features.stuckCheck`, off by default): a turn the person started ended on stuck wording,
  and what came of it. `outcome` is `nudged` (the dog was told once, in that chat, to try another way), `not-confident`,
  `persons-call` (the words are about an approval, a sign-in, a key or money, so nothing was asked), `no-service`
  (no computers key to ask the decision model with), `refused` (that key has no plan for decisions, or today's are used
  up), `timeout`, `failed`, `moved-on` or `not-sent`. `p` is the decision model's probability that the dog could
  still carry on. No message text is kept. Asking sends the start of the person's request and the end of the reply, with
  secrets masked, to the decision model on the computers service.
- `timing.reply`: one reply, in seconds from the person's message. `promptSent` is when the engine took the prompt,
  `engineReady` when it began the turn, `modelAnswered` when the model's first output arrived, `firstThinking` and
  `firstWords` its first thinking and first text, and `firstShown` when the apps got the reply's first finished block:
  the wait the person sees. Also `started`, `done`, `ok` and `stopReason`; `engine`, `model`, `effort` (the Thinking
  setting) and `warm` (true when the chat's engine was already running, false when it had to start); `tools`,
  `toolsBeforeText`, `holdsBeforeText` and the first hold's reason `holdWhy` (`reply-first`, `hand-off`,
  `foreground-helper`, `question` or `files`); `promptTokens` (the first model call's prompt), and the turn's
  `inputTokens`, `cacheRead` and `cacheWrite`; `restart`, why a Claude engine had to restart before this prompt
  (`context reset`, or `changed` and what changed, such as `system` or `mcpServers`). A mark that never came is `null`.
- `timing.turn-start`, `timing.claude-turn-start`, `timing.codex-turn-start`, `timing.server-start`: how long each
  step of starting a reply, a Claude or Codex turn or the home itself took, with the `total`.
- `timing.loop-held`: the home's server could not answer anything for `held` seconds, with what it was doing
  (`during`). The home log has the matching profile of what ran.
- `desktop.error`: an error the desktop app threw or a part of its screen caught: the error, `where` in the app's own
  code, `way` (`error`, `rejection` or `render`) and the page. Each distinct error is sent once, at most twenty a day.

## How it is kept

- One JSON line per entry in `diagnostics/<year>-<month>.ndjson` under the home's data folder, kept for 90 days.
- A month stops taking entries at 48 MiB and counts what it dropped, so a runaway writer cannot fill the disk.
  Timings stop at two thirds of that, so there is always room for what went wrong.
- Secrets are masked before anything is written.
- The phone and the desktop post to `/api/diagnostics/client`: plain values only, 64 KB at most, 60 reports an hour
  for the whole home.
- `GET /api/diagnostics` answers only the owner's own sessions, never a dog's own tools. It takes `since` (`30m`,
  `2h`, `3d` or a date), `until`, `kind` and `skip` (a name or its start), `source`, `thread` and `limit` (up to 500).

## Adding a diagnostic

- In the home, call `noteDiagnostic("area.what", { botId, threadId, note, fields })` from
  `server/laterdog/diagnostics-journal.ts` where the decision is made. Name it `area.what` in lowercase.
- Record the cause and the inputs, not only the outcome: what was checked, what answered, what was decided.
- Keep `fields` plain (text up to 160 characters, numbers, true or false) and at most 24 of them; use seconds for
  durations.
- On the phone or the desktop, build a report that `clientDiagnostic` accepts, post it once, and cap it per device and
  per day.
- Test that the entry is written by the code that makes the decision, with the fields a reader needs.
