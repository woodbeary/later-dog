# Where later.dog runs on Cloudflare

Everything later.dog runs on Cloudflare is placed in **US West** (`wnam`), close to the people who use it today. One
file decides it: [`shared/placement.ts`](../../shared/placement.ts). A test,
[`shared/placement.test.ts`](../../shared/placement.test.ts), fails when anything is created without it.

## How each kind of piece is placed

| Piece | Where its place is decided | What later.dog does |
|---|---|---|
| Durable Objects (homes, coordinator dogs and chats, computer registries, task and pool lines, computers, boxes, the supervisor) | Cloudflare creates an object near the first request that reaches it, and the object never moves. A location hint on that first `get()` overrides this. | Every stub comes from `placedObject` or `placedObjectById`, which pass `locationHint: "wnam"`. A raw `idFromName`, `idFromString`, `newUniqueId`, `getByName`, `getContainer` or `getRandom` in Worker code fails the test. |
| Containers on the `default` scheduling policy (homes `CloudHomeHost` and `CloudHomeHostLarge`, the supervisor) | Cloudflare starts each instance in "the nearest free prepared instance", which is not tied to its Durable Object, and may pick another place at every start. | Every such container in every Wrangler file carries `"constraints": { "regions": ["WNAM"] }`. The test fails on one without it. |
| Containers on the `durable_object` scheduling policy (computers `DogComputer`, `PoolHost`, `PersonalBox`) | They run where their Durable Object runs. Cloudflare does not accept region constraints for them. | Placed through their Durable Object's hint. |
| R2 buckets | Fixed when the bucket is created. | `laterdog-homes`, `laterdog-homes-test`, `laterdog-box-state` and `laterdog-state-west` are in WNAM. The test fails on a bound bucket that is not on its list of buckets created in WNAM. |
| D1 databases | Fixed when the database is created. | `laterdog-control-plane`, `laterdog-composio` run in WNAM. The test holds databases to the same kind of list. |
| Worker front doors | Run at the edge nearest the caller. | Nothing to place for the home, computers, coordinator and supervisor Workers: their work happens in the Durable Objects and containers above, which are placed. The accounts and Composio Workers mostly talk to their D1 databases, which already run in WNAM, so Smart Placement would not move them for callers in the West. |

## Why the hint must be on every stub

A hint is read only on the very first `get()` that creates an object. Requests reach objects from many places: the
person's phone at the nearest edge, a home's container calling `cloud.later.dog` from wherever that container started,
cron triggers that run wherever Cloudflare picks, and service bindings that run in the caller's location. Before
December 4, 2026 none of them gave a hint, so an object's place depended on which of these happened to come first.

## A home reached first from the coast

A Cloud home on `CloudHome` runs its computer beside its Durable Object, so the object's place is the home's place. Its
stub comes from `placedObjectFrom(namespace, name, callerColo)`, which leaves the hint off when the code creating the
object runs on the coast (`COAST_COLOS`: LAX, SJC, SFO, SMF, SAN, PDX, SEA) and keeps it for every other caller and
for one whose place is unknown. The caller's colo is `request.cf.colo` for a request to the home's own address, and
the colo of the Worker isolate itself for calls through `HomesApi`, read once per isolate from the trace
(`workerColo()`): a service binding runs where its caller runs, so that is the colo of the sign-in or app request
behind it. Measured on December 9, 2026 from Los Angeles: 20 of 20 objects created with no hint stayed on the coast
(LAX 13, SJC 7); with the hint 3 of 40 went to Dallas and 3 to Denver.

## A new home's pieces in its own city

A home calls its box, its pool, and its coordinator objects (each dog's queue, each chat, the search indexes) many times
per folder open and command, so they must sit in the home's city: Los Angeles to San Jose alone is 14 ms a round trip,
and Dallas 38 ms. Hints cannot do that. Measured on December 9, 2026 from objects in each city creating 20 new objects:
with no hint, an object in Dallas or Denver kept 20 of 20 in its city, one in Los Angeles 8 (the rest in San Jose), one
in San Jose 10, one in Seattle none; with the hint every city scattered (Los Angeles 9 of 20, 2 to Dallas).

So a new home names its city and keeps only pieces that report it (`shared/placed-beside.ts`):

- When a `CloudHome` record is created and the home has no former object and no saved files, the record takes the
  object's own colo as its `place`. The computer gets it as `LATERDOG_HOME_PLACE` and sends it as `x-laterdog-place`
  on every call to the box and the pool; the home's address adds it to every coordinator call (`home-place.ts`,
  asked of the home once per isolate).
- `placedBeside(namespace, name, place)` creates the object under `name` without the hint when the caller is in that
  city. The object answers `claimPlace` once: it keeps itself if its own colo is the place, and refuses for good
  otherwise. The caller then tries `name~1`, `name~2`, up to 16; the sixteenth is kept wherever it is. A refusal is
  stored, so a retry, a second creator or a caller without a place walks to the same object.
- A pool line places its engine hosts beside itself the same way.
- Homes that exist have no `place`: their pieces answer to their own names as before, after one `claimPlace` call per
  name per isolate.

Rehearsed on throwaway objects on December 9, 2026: of new homes made from the coast (Los Angeles, San Jose, Seattle),
120 of 120 had home, box, pool and coordinator object in one city; from Dallas and Denver callers 106 of 110. Before,
1 of 20 from Los Angeles and 6 of 20 from Dallas. The ones apart sat in Seattle: a caller away from the coast creates
the home with the hint, which can land in Seattle, and no new object created from Seattle stays there.

## Seeing where something runs

- Each Durable Object writes one line when it wakes: `laterdog placement: <kind> <object id> colo=<XXX> hint=wnam`,
  read from `https://www.cloudflare.com/cdn-cgi/trace`. Find them in Workers observability for `laterdog-home`,
  `laterdog-coordinator`, `laterdog-computers` and `laterdog-supervisor`.
- Containers: `cf containers applications instances list --application-id <id> --state active` shows each running
  instance's `location.name` (for example `lax10`) and `location.region`.
- Buckets: `cf r2 buckets get <name>` shows `location`. Databases: `cf d1 get <name>` shows `running_in_region`.

Cloudflare's `wnam` covers Dallas (`dfw`) and Denver (`den`) as well as the coast. Measured on December 4, 2026 with a
throwaway Worker that created objects and read their colo:

- Created by code running in Asia: with no hint 13 of 13 objects stayed in Asia (KIX, NRT, HKG, SIN, ICN); with the
  hint 13 of 13 went to the US (DFW 5, LAX 4, SJC 3, DEN 1).
- Created by code running in Los Angeles: with no hint 42 of 42 stayed on the coast (SJC 25, LAX 17); with the hint
  SJC 21, LAX 14, DFW 7.

So the hint trades a one-in-six chance of Dallas (about 30 ms farther from Los Angeles) for never landing next to a far
caller. Durable Objects have no narrower hint than `wnam`.

## Moving something that already exists

A Durable Object cannot move. To move one, create a new object (a new name) with the hint and carry its state over.
A container on the `default` policy moves at its next start once its Wrangler file has the region constraint, so a
full `wrangler deploy` of that Worker moves it. A bucket or database moves by creating a new one in WNAM, copying, and
switching the binding.

The supervisor's state moved this way: `laterdog-state` was created in ENAM in October 2026, and its 16 objects
(3.3 MB) were copied to `laterdog-state-west` on December 5, 2026. The supervisor reaches the bucket only through its Worker's outbound handler, so
a Worker deploy with `--containers-rollout=none` switches it without restarting the container. Objects written to the
old bucket between the copy and the deploy are copied again afterwards. The old bucket is kept until the supervisor
has restored from the new one once.

Deploys that restart homes or computers go through `scripts/live-deploy.mjs`, which waits until nobody is using
them and a prepared instance waits in the target region ([live-deploys.md](live-deploys.md)). The plan for moving
existing computers is in [computers-west-move.md](computers-west-move.md).

## Per person later

`DURABLE_OBJECT_REGION` and `CONTAINER_REGIONS` are single values today. When people outside the US West use
later.dog, the place for a person's home and computers can be chosen from that person's account at the moment the
objects are first created, in this same file.
