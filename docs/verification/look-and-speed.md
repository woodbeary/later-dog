# Look and speed

Three checks: a report you read, two numbers that fail the tests when they grow,
and a run of the tests with the clock ahead. All of them use invented fixtures.

## The report

```sh
node --experimental-strip-types scripts/desktop-look.ts --out .laterdog-scratch/look
```

It starts a fake-engine fixture server, sends one message to one dog, and takes
pictures of the chat, the sidebar, the Computer panel and Settings, in a light
and a dark skin. It then builds the window and runs
`scripts/desktop-perf.ts --budget --budget-quick`. The folder gets `report.md`,
the eight pictures and `perf.json`. `--dist DIR` reuses a build you already made.

`report.md` starts with `LOOK: PASS` or `LOOK: FAIL`, and the command exits 0 or 1.
It passes when all eight pictures were taken, the page threw no error, and the
four redraw lines below hold. Every other redraw, pixel, task, frame and duration
line is printed and does not decide. A person still has to look at the pictures.

The pictures use the browser the other interface checks install; set
`LATERDOG_AGENT_BROWSER_PATH` and `AGENT_BROWSER_EXECUTABLE_PATH` to use one you
have. The speed check takes `PERF_BROWSER`, then `AGENT_BROWSER_EXECUTABLE_PATH`,
then `/usr/bin/chromium`, then the installed one.

## Redraws

`scripts/desktop-perf-budget-ui.e2e.test.ts` builds the window and runs
`scripts/desktop-perf.ts` against it. Like the other interface checks it runs in
the local gate and on task machines alike:

```sh
pnpm exec vitest run scripts/desktop-perf-budget-ui.e2e.test.ts
```

It needs `playwright-core` (installed with the checkout) and a Chromium. Where
`agent-browser` resolves, or with `LATERDOG_UI_E2E=1`, which task machines set, it
installs the pinned browser when none is found; otherwise it says what is missing
when it skips. The local merge gate counts that skip as a failure unless
`LATERDOG_GATE_NO_BROWSER=1` names the gap.

Four lines of `scripts/desktop-perf.budget.json` decide it, and decide the report:
commits and components redrawn while typing, and while four other dogs work. On a
task machine (2026-12-23) they stayed inside the budget in every run, from an idle
one to a load that made the fixed piece of work (`calibration.ms`, about 180 ms
idle) take 1,860 ms. So they are judged whatever the calibration says. They have
not been measured on a Mac.

- One extra component redrawn for each of the 119 keys is over the typing line.
- The other-dogs lines are loose: healthy runs redrew 600 to 755 components
  against a limit of 850, so a change that adds less than about 100 can pass.
  Their commits were 30 to 49 against a limit of 51.

The other redraw and pixel lines are printed and not judged, by the test or the
report. A working turn is over its four lines and a landing reply moves rows about
336 px on a task machine, so judging them would fail every run. The window built
from `b1f90b97f` (2026-11-25, when the budget was last set) goes over on the same
lines there with the same pixels moved, so these figures point at the budget or
the measuring rather than at a later change to the window. Why is not yet known.
So a new redraw that shows only in the dog's own working turn, or a reply that
moves the page when it lands, fails neither check. Judge those lines again once
the budget holds on a task machine.

## Prompt size

`scripts/dog-prompt-budget.test.ts` builds what eight invented dogs are told, one
of each kind on each engine, and fails when one of them is told more bytes than
`scripts/dog-prompt-baseline.json` records, in the fixed part or in the first
note. There is no allowance. The dogs have "Ask first" rules and a dozen skills,
and dogs with a cloud computer are counted with page tools and the settled screen
on, as they are unless switched off.

The fixture keeps its own list of sections, so the test also reads the section
names out of `server/index.ts` and fails when the server has one the fixture
neither counts nor names as left out. Left out today: connected MCP servers,
mentions, the routine run and webhook notes, and the instructions of a picked
skill. Those can grow without failing it, and so can a longer wording that only
shows with settings the eight do not have. Paths, the time zone and the running
app's settings are fixed before counting, so the count does not depend on the
computer. When a change means to grow a prompt, record the new sizes in the same
change and say why:

```sh
node --experimental-strip-types scripts/measure-dog-prompt.ts --save scripts/dog-prompt-baseline.json
```

After merging `main`, record again instead of choosing one side of the file.

## The clock ahead

```sh
node scripts/clock-ahead.mjs server/recent-work.test.ts
```

This runs the named test files (all of them when none are named) twice, with the
clock 7 and then 30 days ahead and the files in a shuffled order. It ends with
`CLOCK-AHEAD: PASS` or `FAIL` and the seed; `--seed N` repeats an order and
`--days 90` picks other distances. It is run by hand; nothing schedules it.

The whole suite has not been run this way, so which tests fail only because of the
date is not yet listed.

What it shifts: `new Date()`, `Date()` and `Date.now()` inside the test process.
What it does not shift, so a failure there can be the runner's own doing:

- file times, so a file written during a test looks days old;
- processes a test starts, such as a fixture server, which keep the real clock;
- `performance.now()`, timers, and `Intl` formatting called without a date;
- code that does not go through `vitest.config`'s setup file, such as the
  `node --test` suites and the Cloudflare packages.
