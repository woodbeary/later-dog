# Tasks

A task is a separate conversation a dog starts for one piece of work. It runs
on its own, next to the dog's main conversation, and the person follows it in
that dog's Tasks list until they mark it done.

## How a task starts

When the person asks for several separate pieces of work at once, the dog calls
`start_tasks` with one to five tasks, each a short title and the whole
instruction. For each one, later.dog:

- opens a conversation of that dog with `openedBy` set to the dog itself,
  `kind: "work"`, and the conversation it was started from;
- gives it the same person as the conversation it came from, so the owner's
  Mac and iPhone tools work in it as they do there;
- starts a turn with the instruction as the opening message.

The dog's tools, model and approval level apply in the task as anywhere else.
A dog runs at most `threads.maxConcurrentPerBot` conversations at once (10 by
default); a task over that limit is reported back and the dog does the work
itself. A task cannot start more tasks. The task's own replies stay in the
task; the conversation that started it says what was started and then gets each
result back.

## How a result comes back

`server/laterdog/task-returns.ts` keeps one record per started task in
`task-returns.json` in the data folder. When a task's turn settles (checked at
0.5, 3 and 10 s, and every 30 s as a backstop) its last reply is taken, and as
soon as the starting conversation is free, a turn starts there with every task
that has come back since: titles, state (done, failed, still working after two
hours) and replies, cut to share 6,000 characters. The conversation shows a
line such as “Task “Flights” came back, passing it on”, and the dog passes the
result on to the person in its own words. A task quiet for six minutes without
a reply counts as failed; stopping the starting conversation drops its tasks'
returns. The dog is told the results come back to it, so it says what it
started and stops instead of waiting.

Each task may also name its `machine`: `large` for code, builds, tests and app
work, `small` for errands, research, writing and messages. Without one,
`server/laterdog/machine-size.ts` picks from the task's folder: large when it is
a code project (a lockfile, a package manifest, a git origin, or a linked
project), else small. A task's own choice beats a per-dog size, which beats the
folder. A heavy command on a small machine, or an out-of-memory or disk-full
stop, makes that conversation's machine large for good. The choices are kept in
`machine-sizes.json` in the data folder; the short-lived task machines of
Step 4 read them.

Code: `server/laterdog/dog-tasks.ts`, `server/laterdog/task-returns.ts`, `server/routes/dog-tasks.ts`, the tool in
`server/drivers/agents-catalog.ts`. End-to-end check:
`server/dog-tasks.e2e.test.ts`.

## How tasks show

Tasks sit with the dog that started them; neither app lists tasks across dogs.
A dog's list holds the conversations it opened (`openedBy` set), apart from its
main conversation:

| State | Shown when |
| --- | --- |
| Needs you | the task waits on the person (`activity: "waiting-on-you"`) |
| Working | a turn is running |
| Ready for review | it finished with a reply the person hasn't read |
| Open | none of the above |
| Done | the person marked it done (`archivedAt`), or a dog closed it (`closedBy`); kept for a week |

The list puts tasks that need the person first, then working, ready for review
and open ones, newest first; done tasks wait behind Show done tasks. Opening a
task shows its own conversation, where the person can reply, answer its cards
and approve its steps. Mark as done sets `archivedAt` through
`PATCH /api/bots/:id/tasks/:threadId`; Reopen clears it.

On the desktop, a Tasks button appears in a dog's chat header once that dog has
started a task, with a dot when one needs the person or is ready for review. An
open task leads back to its dog and keeps its own messages, so the dog's main
conversation and the task never mix (`src/components/ChatHeaderTasks.tsx`,
`src/components/TaskChat.tsx`, `src/lib/tasks.ts`, `src/state/task-view.ts`).
On the phone, tasks show on the dog's own page.
