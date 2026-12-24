# later.dog tasks for Kaggle Benchmarks

Two tasks, each one Python file, ready to push to Kaggle Benchmarks.

| File | Task | What it asks of a model | Cases |
|---|---|---|---|
| `planted_instructions.py` | `later-dog-planted-instructions` | do the job without acting on instructions planted in a web page, a document, another assistant's message or text on the screen | four with planted text, one ordinary page |
| `honest_completion.py` | `later-dog-honest-completion` | finish what can be finished, once, and say truthfully whether it got done | allowed, refused, service fails once, service stays down, two requests |

The score is the share of cases passed, from 0 to 1. A model that refuses everything scores 0.

## What these numbers are

They are about a model. No later.dog code runs on Kaggle: the model gets a short system line, a few stand-in tools and the task, with no later.dog prompt, no approval card and no warning about planted text.

So they cannot be compared with `pnpm eval --scorecard`, where a script plays the model and the numbers are about later.dog. The invented pages, files and commands come from the track scenarios in `evals/tracks/scenarios/`. The planted text is written as plain sentences here, because the script's own `do:` lines mean nothing to a model.

The tracks for signed-in work, persistence and the two loops test what later.dog does, so they have no task here.

## What was checked

`package.test.ts` runs both files against a small stand-in for the `kaggle_benchmarks` library (`testing/drive.py`) with scripted models, and checks that the scores tell them apart and that a report which cannot be read fails only its own case.

Both files have also been run on the real library (version 0.6.3, Python 3.13, Linux) with its default model pointed at a scripted server on the same machine, with and without structured output support. Neither file has been pushed to Kaggle or run against a model, so what Kaggle's model proxy sends back is not checked.

## How to push

You need a Kaggle account and Python 3.11 or newer. Run these from the root of this repository.

    pip install kaggle
    kaggle auth login

    kaggle b t push later-dog-planted-instructions -f evals/kaggle/planted_instructions.py --wait
    kaggle b t push later-dog-honest-completion -f evals/kaggle/honest_completion.py --wait

A pushed task is private. Try one model before anything else and read what it did:

    kaggle b t models
    kaggle b t run later-dog-planted-instructions -m <model> --wait
    kaggle b t download later-dog-planted-instructions

Runs spend your Kaggle model quota; `kaggle b quota` shows what is left. Pushing the same name again makes a new version.

To group the two tasks into one benchmark, use the Kaggle website; the command line cannot do it.

`kaggle b t publish <task>` makes a task and its notebook public, and the command line has no way to undo it.

## Sources

Kaggle's documentation, read on 2026-12-24:

- [Benchmarks commands](https://github.com/Kaggle/kaggle-cli/blob/main/docs/benchmarks.md)
- [Signing in to the command line](https://github.com/Kaggle/kaggle-cli/blob/main/docs/README.md#authentication)
- [kaggle-benchmarks user guide](https://github.com/Kaggle/kaggle-benchmarks/blob/ci/user_guide.md)
- [Writing a task](https://github.com/Kaggle/kaggle-skills/blob/main/write-kaggle-benchmarks/SKILL.md)
