# Moving a home to a new object near its person

A home on `CloudHome` runs its computer beside its Durable Object, and an object never moves. A home moves by handing
itself to a new object, created near its person, through the same takeover a home already uses to leave its old class
([home-images.md](home-images.md)).

## The setting

`HOME_GENERATIONS` in the home Worker's vars, JSON from account to that account's generations:

```json
{ "<account id>": [0, 1] }
```

- Generation 0 is the object every home has today, named by its machine id. Generation `n` is named
  `<machine id>/generation-<n>` (`cloudHomeName`).
- The last generation listed is the front door: the Worker routes the home's requests and `HomesApi` calls to it.
- An account the setting does not name has `[0]`, so nothing changes for any home until a deploy names it. Accounts
  listed through `CLOUD_HOME_ACCOUNTS = *` alone are not moved; list the account by id.
- Each object also remembers the generations it handed the home to (`handedTo` in its record), and counts them among
  the objects it may take the home from. So a later setting that leaves a generation out never starts a second
  computer beside one that still holds the home.

## What happens

1. A deploy sets `[0, 1]`. The next request that reaches the home creates generation 1. A request to the home's
   address that entered Cloudflare on the coast creates it without the West hint (`placedObjectFrom`,
   [placement.md](placement.md)), so it is created where that request entered.
2. While generation 0 holds the home, generation 1 forwards every request to it, as `CloudHome` does for an old class.
3. Generation 1's keep-up (every 60 s) asks generation 0 for its report. Once generation 0 no longer counts itself the
   front door (it can keep the previous Worker version for about five minutes), the person is away, no dog is
   working, nothing waits in it and no routine is due, generation 1 claims the home: generation 0 stops its computer,
   which makes its final save, and generation 1 starts its own at the next keep-up after that computer exited. Saved
   files are not copied: every generation uses the same state home in R2.
4. Generation 1 carries the queued and dropped messages, owner keys, desk devices and desk brain, and tells generation
   0 it took them, with its generation.

**Way back:** a deploy that sets `[1, 0]`. Generation 0 is the front door again and takes the home back the same way,
once its person is away. Generation 0 is kept for this; nothing deletes it.

## Limits

- The move waits for the person to be away, also on the way back. A generation whose server no longer answers its
  activity check holds the home (`no-activity`) until it answers or its hang watch restarts it.
- Never roll the home Worker back to a version without this setting once a home has moved: that code knows nothing of
  generation 1, so generation 0 would start a second computer on the same saved files.
- Where the new object lands is where the first request that reaches it entered. Check its placement line
  (`laterdog placement: home <id> colo=…`) before the takeover; if it landed elsewhere, set the next generation.
- Objects the home created keep their places: its coordinator objects (each dog's queue, each chat), its personal box
  and its pool line and hosts. A caller in Dallas that creates an object with the West hint gets Dallas 14 times in
  20 (measured December 9, 2026), so they sit beside a home that was in Dallas when it created them. Moving the home
  alone makes every call between them cross the distance it saved.
