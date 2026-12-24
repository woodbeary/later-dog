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
redraw and pixel lines it judges hold (below). Task, frame and duration lines are
printed and do not decide. A person still has to look at the pictures.

The pictures use the browser the other interface checks install; set
`LATERDOG_AGENT_BROWSER_PATH` and `AGENT_BROWSER_EXECUTABLE_PATH` to use one you
have. The speed check takes `PERF_BROWSER`, then `AGENT_BROWSER_EXECUTABLE_PATH`,
then `/usr/bin/chromium`, then the installed one.

## Redraws

`scripts/desktop-perf-budget-ui.e2e.test.ts` builds the window and runs
`scripts/desktop-perf.ts` against it. Like the other interface checks it runs
wherever it finds what it needs, in the local gate and on task machines alike:

```sh
pnpm exec vitest run scripts/desktop-perf-budget-ui.e2e.test.ts
```

It needs `playwright-core` (installed with the checkout) and a Chromium. With
`LATERDOG_UI_E2E=1`, which task machines set, it installs the pinned browser when
none is found; otherwise it says which one is missing when it skips. The local
merge gate counts that skip as a failure unless `LATERDOG_GATE_NO_BROWSER=1` names the gap.

Only four lines of `scripts/desktop-perf.budget.json` decide it: commits and
components redrawn while typing, and while four other dogs work. It prints every
other redraw and pixel line without judging it. So a new redraw that shows only
in the dog's own working turn, or a reply that moves the page when it lands, does
not fail this test. The report above judges those lines too; run the full budget
for task and frame times ([desktop-performance.md](desktop-performance.md)).

The working-turn and reply-landing lines are left out because they were over
budget on a task machine when the test was added (2026-12-23), so they would have
failed every run. One run of the window built from `b1f90b97f` (2026-11-25, when
the budget was last set) went over on the same lines there, with the same pixels
moved, so these figures point at the budget or the measuring rather than at a
later change to the window. Why is not yet known. Put the lines back once the
budget holds on a task machine.

How many commits a turn takes depends on how long the computer needs for it. The
run times a fixed piece of work (`calibration.ms`, about 190 ms on the computer
the budget was set on). Up to 300 ms every line is judged. Above that, only the
lines that stayed put on a heavily loaded computer are: typing commits, typing
components, the rows above a reply landing while following, and the rows in view
while scrolled up. The run names the lines it did not judge, so read that
sentence before trusting a pass. The report uses the same rule.

## Prompt size

`scripts/dog-prompt-budget.test.ts` builds what eight invented dogs are told, one
of each kind on each engine, and fails when one of them is told more bytes than
`scripts/dog-prompt-baseline.json` records, in the fixed part or in the first
note. There is no allowance. Dogs with a cloud computer are counted with page
tools and the settled screen on, as they are unless switched off. It does not
count every dog: text none of the eight is sent, such as the list of imported
skills or a section the fixture leaves empty, can grow without failing it. Paths,
the time zone and the running app's settings are fixed before counting, so the
count does not depend on the computer. When a change means to grow a prompt,
record the new sizes in the same change and say why:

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

What it shifts: `new Date()`, `Date()` and `Date.now()` inside the test process.
What it does not shift, so a failure there can be the runner's own doing:

- file times, so a file written during a test looks days old;
- processes a test starts, such as a fixture server, which keep the real clock;
- `performance.now()`, timers, and `Intl` formatting called without a date;
- code that does not go through `vitest.config`'s setup file, such as the
  `node --test` suites and the Cloudflare packages.
