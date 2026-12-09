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
- The last generation listed is the front door: the one that claims the home and runs its computer.
- A request or `HomesApi` call that entered Cloudflare on the coast is routed to the last generation; any other caller
  is routed to the first one listed, which serves the home while it holds it and forwards to the generation that
  holds it after a move. Only a caller on the coast can therefore create the new object. A home's own container, its
  box and its computers call its address from wherever they run (a box opening one folder made 12 such calls on
  December 9). In the rehearsal, on a test Worker without edge routes, the home's own arrival checks from Dallas
  created the new object in Dallas before any request from Los Angeles arrived.
- An account the setting does not name has `[0]`, so nothing changes for any home until a deploy names it. Accounts
  listed through `CLOUD_HOME_ACCOUNTS = *` alone are not moved; list the account by id.
- An object that hands the home over remembers the generation it handed it to (`handedTo` in its record), counts it
  among the objects it may take the home back from, and passes every request to release the home on to it. So a
  later setting that leaves a generation out, or takes the account off `CloudHome`, never starts a second computer
  beside the one that holds the home. An object forgets its successor when it holds the home again.

## What happens

1. A deploy sets `[0, 1]`. The next request from the coast creates generation 1 without the West hint
   (`placedObjectFrom`, [placement.md](placement.md)), so it is created where that request entered.
2. While generation 0 holds the home, generation 1 forwards every request to it, as `CloudHome` does for an old class.
3. Generation 1's keep-up (every 60 s) asks generation 0 for its report. Once generation 0 no longer counts itself the
   front door (it can keep the previous Worker version for about five minutes), the person is away, no dog is
   working, nothing waits in it and no routine is due, generation 1 claims the home: generation 0 stops its computer,
   which makes its final save, and generation 1 starts its own at the next keep-up after that computer exited. Saved
   files are not copied: every generation uses the same state home in R2.
4. Generation 1 carries the queued and dropped messages, owner keys, desk devices and desk brain, and tells generation
   0 it took them, with its generation.

Afterwards `[1]` sends every caller to generation 1 directly; generation 1 still knows generation 0 only if the
setting lists it, so keep `[0, 1]` while the way back may be needed.

**Way back:** a deploy that sets `[1, 0]`. Generation 0 is the front door again and takes the home back the same way,
once its person is away. Generation 0 is kept for this; nothing deletes it.

## Limits

- The move waits for the person to be away, also on the way back. A generation whose server no longer answers its
  activity check holds the home (`no-activity`) until it answers or its hang watch restarts it.
- Never roll the home Worker back to a version without this setting once a home has moved: that code knows nothing of
  generation 1, so generation 0 would start a second computer on the same saved files.
- Where the new object lands is where the first request from the coast entered. Check its placement line
  (`laterdog placement: home <id> colo=…`) before the takeover; if it landed elsewhere, set the next generation.
- Calls from Dallas (the box, its computers) reach a moved home through the first generation's object: one more hop
  inside Dallas, about 5 ms.
- Objects the home created keep their places: its coordinator objects (each dog's queue, each chat), its personal box
  and its pool line and hosts. A caller in Dallas that creates an object with the West hint gets Dallas 14 times in
  20 (measured December 9, 2026), so they sit beside a home that was in Dallas when it created them. Moving the home
  alone makes every call between them cross the distance it saved.
