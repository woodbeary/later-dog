## Asked

<!-- What was asked for, short and fit to publish. No private chat text. The distortion audit judges the change against this. -->

## What changed

<!-- One paragraph: the behaviour before, the behaviour after, and why. -->

## Proof

<!-- later.dog merges evidence, not promises. Paste the command and its real output, or link the screenshot / recording.
     "Fixture success does not qualify a live provider": say which of these you actually ran. -->

- [ ] `pnpm lint && pnpm typecheck`
- [ ] `pnpm laterdog:test` (and the test files this change touches)
- [ ] For server or conversation changes: an isolated fixture per `docs/verification/README.md`, never the live app data
- [ ] For anything a person sees: a screenshot from the built-in browser or the app

## Limits

<!-- What this does not do yet, and any native limitation it depends on (keep `capabilities.limitation` truthful). -->

By opening this pull request you agree that your contribution is licensed under the Apache License 2.0, like the rest of later.dog.
