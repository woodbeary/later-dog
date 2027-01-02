# later.dog cloud computers

Every dog gets its own Linux desktop on Cloudflare. The dog drives it over an API: shell commands, files, screenshots,
and `xdotool` for mouse and keyboard. The person opens a signed link to watch the screen live, and can take it over.
A computer nobody uses goes to sleep by itself: its disk is snapshotted and the container stops. An idle computer costs
nothing but its snapshot. Waking it restores the files.

The host can stop a container at any time, so a computer in use also saves its disk every 10 minutes and a couple of
minutes after it goes quiet. One that stops on its own wakes from that save, and a note in `~/unsent-work` tells the dog
what was lost. That save sits beside the one made at sleep: Reset still goes back to the last sleep, and a save that
fails to start twice gives way to it.

## Live deployment

- API: `https://cloud.later.dog/v1`, the Worker's custom domain. `wrangler.jsonc` turns its `workers.dev` address and
  preview URLs off (`workers_dev` and `preview_urls` are `false`); the `workers.dev` address answered 404 on 2026-11-03.
  later.dog's server maps an old `~/.laterdog/computers.json` that still names it to `cloud.later.dog`.
- Worker `laterdog-computers`, version `3a99e249-d21c-435f-8fde-55a0dd3ef427` (deployed 2026-11-20 from main `1c6200839`
  with the image pin below).
- Image `laterdog-computers-dogcomputer-desktop@sha256:18b989e739bbe7fcbdc978f9b9daf68b114e72229d7bbe07851aecf000a56944`,
  built from main `1c6200839` with `wrangler containers build -p`. Its Chromium listens for DevTools on `127.0.0.1:9339`,
  which later.dog uses to close the tabs a finished task left open, and its policy caps the disk cache at 100 MB. Before
  the deploy it ran on a throwaway Worker: Chromium 156 started, opened a page, and `chrome://policy` listed
  `DiskCacheSize` 104857600, Mandatory, Machine, OK. After the deploy, `POST /computers/:id/update` moved a test home
  dog's computer to it with its files, and the same three checks passed there.
- Pinned next, not deployed yet: `wrangler.jsonc` names
  `laterdog-computers-dogcomputer-desktop@sha256:6c9a67f6e9c0f00b3237cba334c6aea633715b414787dce5bbc616514b6dc7a3`,
  the image above without Debian's `/etc/chromium.d/dev-shm`. Cloudflare mounts `/dev/shm` twice, so that file's
  unquoted size test printed `[: 67108864: unexpected operator` from dash at every Chromium launch; `chromium-flags`
  already passes `--disable-dev-shm-usage`, which was all the file did. On a throwaway Worker the image started
  Chromium with no such line, `chrome://policy` listed `DiskCacheSize` 104857600 OK, and a clipboard paste reached a
  page. The next `pnpm run deploy` puts it live.
- The key is in `~/.laterdog/computers-key` and the base URL in `~/.laterdog/computers.json` (both mode 600).
- later.dog's server uses these computers instead of Boat as soon as `~/.laterdog/computers.json` exists
  (`server/laterdog/cloud-computers.ts`). Delete that file to go back to Boat.

## Measured

Live runs on 2026-10-08, size `standard`: four runs of `pnpm run smoke`, one idle-policy run, two delete runs and one
run in a real browser. Times are from the client unless marked "inside": those come from the Durable Object's own log.

| What | Time |
| --- | --- |
| Create to `running` | 6.6 s, 6.7 s and 6.6 s in the last three smoke runs. POST answers in 1.2 to 1.4 s. Inside: ready 4.4 to 7.0 s after start in six of eight boots. |
| Create to `running`, slow boots | 18.6 s for the first boot after the deploy (POST took 16.4 s). Inside: 18.2 s and 15.1 s, two of eight boots. Probably a host fetching the image (not confirmed). |
| Sleep (snapshot, then stop) | 4.9 to 5.0 s (5.7 s once). Inside: the snapshot took 4.2 to 4.9 s for 1.6 MB of changes. |
| Wake to `running` (from the snapshot) | 5.6 to 5.8 s. POST answers in 1.3 to 1.6 s. Inside: ready 4.6 to 5.3 s after start. |
| exec round trip (`uname -a && whoami && echo $DISPLAY`) | 110 to 180 ms |
| File PUT / GET | about 100 ms / 130 to 350 ms |
| Screenshot (1280×800 JPEG, about 84 KB) | 140 to 270 ms |
| Viewer WebSocket to the VNC greeting | 0.3 to 0.5 s |

Those numbers are from before the readiness change below. `running` then meant the XFCE panel and wallpaper were on
screen. Now it means the screen answers (see Waking and readiness).

The idle run used a temporary deploy with `IDLE_SLEEP_MINUTES=1`. A viewer with a finished VNC handshake stayed open for
104 s, sending nothing, and the computer stayed awake. 68 s after the viewer closed, the computer snapshotted itself
(358 KB in 4.5 s) and went to sleep. The deploy was then put back to 15 minutes.

## How it works

```
later.dog server ──Bearer ldc_…──▶ Worker laterdog-computers ──RPC──▶ DogComputer Durable Object ──ctx.container──▶ desktop container
person's browser ──/desktop/<id>/<token>/──▶ Worker ──fetch──▶ DogComputer ──WebSocket──▶ websockify :6080 ─▶ x11vnc ─▶ Xvfb :0
```

- `src/index.ts`: the Worker. It routes the API and the desktop links. It also exports `ComputersApi`, the same API for
  other Workers on the account through a service binding (see Service binding).
- `src/computer.ts`: `DogComputer`, one Durable Object per computer. It starts the container from the image or from the
  latest snapshot, picks the instance size, keeps the computer's record, runs commands, bridges the viewer's WebSocket,
  and uses its alarm for readiness and the idle policy.
- `src/registry.ts`: `ComputerRegistry`, one Durable Object. It lists computers and enforces
  `Idempotency-Key` replays. Each computer's own object stays the truth.
- `src/trial.ts`, `src/trial-page.ts` and `src/trial-registry.ts`: free trials (see Free trials). `TrialRegistry` is
  one Durable Object, named `trials`. It starts trials, limits them per network and per day, keeps their minutes and
  deletes their computers when they expire. Each trial lists its computers in its own `ComputerRegistry`.
- `src/viewer.ts`: the viewer page. It loads noVNC from the static path `/novnc/<version>/` (see noVNC as static
  assets) and scales the screen to the window. The person can use the mouse and keyboard as soon as the screen appears.
- `src/ready.ts`: what "the screen answers" and "the desktop is drawn" mean, and the viewer's wait for a starting computer.
- `container/`: the image. Debian trixie (`node:24-trixie-slim`), Xvfb at 1280×800, XFCE (window manager, panel,
  desktop and settings daemon, started directly: no session manager), x11vnc on localhost, websockify and noVNC on
  port 6080, Chromium, `xdotool`, `scrot`, `xclip`, `git`, `gh`, Node 24. The user is `dog` (uid 1000) with
  passwordless `sudo`.

## API

Base URL `https://cloud.later.dog/v1`, or your own deployment's domain. Every request needs
`Authorization: Bearer ldc_…`, or a free-trial key `ldt_…` (see Free trials). The Worker stores only the key's SHA-256 (secret `COMPUTERS_KEY_SHA256`). It compares
digests in constant time. The API is for servers: a request with an `Origin` header is refused (403). So a browser can
never call it, even with a leaked key.

Errors are JSON `{ "error": { "code": "…", "message": "…" } }` with a matching status: 400 `invalid_*`, 401
`unauthorized`, 403 `browser_origin` / `trial_size`, 404 `not_found` / `file_not_found` / `no_trial`, 405
`method_not_allowed`, 409 `asleep` / `updating` / `limit_reached` / `is_directory` / `trial_ended` / `trial_used_up`, 413
`too_large` / `prompt_too_large`, 502 `start_failed` / `snapshot_failed` / `pack_failed` / `screenshot_failed` / `container_error`, 503 `not_configured` /
`trials_off` / `trial_unavailable`.

A computer looks like:

```json
{ "id": "cmp_k3v9q2m7x4ab", "name": "Rex", "size": "standard", "state": "running", "desktopAvailable": true,
  "createdAt": "2026-10-08T19:02:11.412Z", "lastActiveAt": "2026-10-08T19:05:40.003Z",
  "snapshotAt": "2026-10-08T18:40:02.950Z" }
```

`state` is `starting`, `running`, `sleeping`, `stopping` or `error` (then `error` says why). `snapshotAt` appears once
the computer has slept. `desktopAvailable` is `true` once the desktop is drawn: a `running` computer whose desktop is
still drawing has it `false` (see Waking and readiness).

| Request | Answer |
| --- | --- |
| `POST /computers` `{ "name"?, "size"?: "small" \| "standard" \| "large" \| "xlarge", "repository"?: "owner/name" }`, optional `Idempotency-Key` header | 201 `{ computer }` in state `starting`. With `repository`, a new computer starts from that repository's saved environment when one is ready (see Saved repository environments), and builds one for the next computer when there is none. It answers once Cloudflare has placed the container (1 to 16 s measured). Sizes: `standard-1` (½ vCPU, 4 GiB, 8 GB disk), `standard-2` (1 vCPU, 6 GiB, 12 GB; the default), `standard-3` (2 vCPU, 8 GiB, 16 GB) and `standard-4` (4 vCPU, 12 GiB, 20 GB). The same key within 24 hours returns the same computer, with header `Idempotent-Replayed: true`. |
| `GET /computers` | `{ computers: [...] }` |
| `GET /computers/:id` | `{ computer }` or 404 |
| `PATCH /computers/:id` `{ "name" }` | `{ computer }` |
| `DELETE /computers/:id` | `{ deleted: true }`. Destroys the container and forgets the computer. |
| `POST /computers/:id/wake` `{ "repository"? }` | `{ computer }` in state `starting`. Boots from the latest snapshot, or, if it has none, from the repository's saved environment when one is ready, or from the image. Poll `GET` until `running`. |
| `POST /environments` `{ "repository", "setupScript"? }` | 202 `{ environment }`. Saves a custom setup script for the repository (`null` puts the default back) and builds its environment if it is missing or due. 403 `environments_not_in_trial` for a free trial key. |
| `GET /environments` | `{ environments: [...] }`: key, repository, `state` (`none`, `building`, `fresh`, `stale`, `expiring`, `uncached`, `failed`), `builtAt`, `rebuildAt`, `expiresAt`, `setupMs`, `lastOutcome` and `error`. |
| `POST /computers/:id/sleep` | `{ computer }` in state `sleeping`. Snapshots the disk, then stops the container. Answers when done. |
| `POST /computers/:id/reset` | `{ computer }` in state `starting`. Throws away everything since the last sleep and boots from the latest snapshot (or the image if it never slept). Desktop links end. 409 `updating` during an update. |
| `POST /computers/:id/update` | `{ computer }` in state `starting`. Moves a running computer to the current image and brings `/home/dog` along (files and logins; apps and packages installed elsewhere are gone). It first snapshots the computer, packs `/home/dog` (without `.cache` or Chromium's session locks, up to 1 GB, 413 `too_large` above) into Durable Object storage, boots the image, unpacks, and snapshots the updated computer before it reports `running`, so a later reset or wake starts from the updated computer with its files. If the files cannot be put back, or the updated computer cannot be saved, it boots the snapshot taken before the update instead. 409 `asleep` unless `running`; 409 `updating` while one is under way. |
| `POST /computers/:id/exec` `{ "command", "timeoutMs"? (default 120000, max 600000), "cwd"?, "env"? }` | `{ exitCode, stdout, stderr, timedOut }`. Runs `bash -lc command` as `dog` in `/home/dog` with `DISPLAY=:0`. Each stream keeps its first 1 MiB. On timeout the command and everything it started are killed (exit 124). 409 `asleep` unless `running`. Exec never wakes a computer. `env` is described below. |
| `GET /computers/:id/files?path=` | The file's bytes, 404 if missing, 413 over 16 MB. Relative paths start at `/home/dog`. |
| `PUT /computers/:id/files?path=` raw body | `{ ok: true }`. Up to 16 MB. Creates missing folders. New files and folders belong to `dog`. |
| `GET /computers/:id/screenshot` | `image/jpeg` of the whole screen, pointer included. |
| `POST /computers/:id/desktop` | `{ url, expiresAt }`: a viewer link valid for 2 hours. It is signed (HMAC-SHA256, secret `DESKTOP_SIGNING_KEY`) over the id, the expiry and the boot count, so it also dies when the computer sleeps. Anyone holding it can watch and take over: share it only with the person. Works while the computer is `starting` too: the page shows "Connecting…" and the screen connects as soon as it answers. 409 `asleep` unless `running` or `starting`. |

### Saved repository environments

A dog's computer that starts work on a repository can start from a saved filesystem instead of the bare image, so the
clone and the first package install are already done.

- **Key.** An environment is keyed by the repository, the hash of its setup script and the computer image, so a new
  script or a new image makes a new environment. The default setup script clones `https://github.com/<owner>/<name>`
  into `/home/dog/repos/<owner>/<name>` and installs with the package manager its lockfile names (pnpm, bun, yarn or
  npm), which also fills that manager's cache. A custom script sees `LATERDOG_REPOSITORY` and
  `LATERDOG_REPOSITORY_DIR`, and the helper `laterdog_install`.
- **Build.** At most one build runs per key, on a fresh computer from the image (its own Durable Object, never listed),
  as `dog`, with a 5-minute budget. A setup that runs longer is stopped and not cached: the environment shows
  `uncached` with the reason and is tried again only after seven days or a script change; each computer then sets the
  repository up itself. After a good setup it records the installed lockfile (so `run_on_computer` copies of the same
  project reuse those packages, see `server/laterdog/computer-runs.ts`), takes a Cloudflare snapshot and removes the
  builder. The snapshot handle is kept in the registry's `environments` table.
- **Use.** A computer with no snapshot of its own starts from the environment's snapshot; one that already has its own
  keeps it. A failed restore falls back to the image on the next wake.
- **Maintenance.** After every start of a computer that came from an environment, it runs `git fetch`, fast-forwards a
  clean branch to its upstream, and installs again only if the lockfile changed (up to 2 minutes). The result shows
  under `computer.environment.maintenance`.
- **Rebuild.** Seven days after a build the environment is `stale`: computers still start from it while it rebuilds.
  Snapshots last 30 days from creation or the last restore, so an environment within three days of that is `expiring`
  and no longer used. A failed build is retried after an hour.
- **Free trial.** Not offered; a trial's computers start from the image as before.

### Task line

One `TaskLine` Durable Object (SQLite) per home key decides which task conversations get a short-lived machine now and
which wait. It keeps the books only: starting, stopping and saving a task machine belong to the task kind of computer.

| Call | Answer |
| --- | --- |
| `GET /v1/task-line` | `{ line: { settings, max, running, waiting } }` |
| `GET /v1/task-line/settings` | `{ settings: { cap, idleMinutes, sizes }, max }` |
| `PUT /v1/task-line/settings` `{ cap?, idleMinutes?, sizes? }` | the line after the change; a raised cap admits waiting work at once, a lowered one lets running work finish |
| `POST /v1/task-line/tickets` `{ key, thread, dog?, size, class }` | 201 `{ ticket }`, `admitted` with `machine: { id, size, computerSize, reused }` or `queued` with `place` and `ahead`; the same `key` answers 200 with the same ticket |
| `GET /v1/task-line/tickets/:id?wait=20` | the ticket; with `wait`, held up to 25 s until its state or place changes. Polling renews an admitted ticket's 2-minute lease |
| `DELETE /v1/task-line/tickets/:id` | `cancelled` while queued (Stop while waiting); `released` once admitted, and its machine turns idle |

- **Admission.** While machines are fewer than `cap` (default 20, at most `TASK_MACHINES_MAX`, 100). The person's own
  messages (`person`) go first, then dog-started tasks and swarm parts (`task`), then routines (`routine`); first come,
  first served inside a class.
- **One machine per thread.** A thread's machine is named from the home, dog, thread and size, shaped like a computer id.
  A thread whose machine is idle gets it back at once, even at the cap; a new size replaces it.
- **Reclaim.** At the cap with work waiting, the longest-idle machine nobody in line is waiting for is stopped first.
  A machine idle for `idleMinutes` (default 5, 2 to 30) is stopped too.
- **Expiry.** A queued ticket nobody polled for 60 s is dropped; an admitted ticket whose lease ran out turns its machine
  idle. An alarm every 30 s, while anything waits or runs, does both.

- **Named lines.** A request with the header `laterdog-line: gate` uses a second line of the same home, with its own
  cap, settings, tickets and machines, so merge-gate runs (`pnpm gate --remote <branch>`) never take a place from the
  home's own tasks. Any other value is refused with 400 `invalid_line`; free-trial keys are refused as on the home's line.

### Warm engine pool

A chat's engine runs on a pool host that stays on while it holds engines, so a reply never waits for a dog's computer
to wake. One `PoolLine` Durable Object (SQLite) per home keeps the hosts and which host each chat's engine is warm on;
each `PoolHost` is a `standard-3` container (2 vCPU, 8 GiB, 16 GB) started from the pool image with
`laterdog-pool-agent serve` as its entrypoint. Pool hosts are placed by their own load, outside the task line's cap.

| Call | Answer |
| --- | --- |
| `GET /v1/pool` | `{ pool: { settings, hosts: [{ id, state, face, bootMs, load, hourlyUsd }], chats, hourlyUsd } }`; `face` is `waking`, `live` or `parking` |
| `POST /v1/pool` | starts the first host if there is none; it stops after 15 minutes with no engine |
| `DELETE /v1/pool` | stops and removes every host |
| `POST /v1/pool/engines` `{ chat, command, env?, wait? }` | 200 `warm` (the same engine again), 201 `cold` (started now), or 202 `waking` with `wait: false` while a host starts; each names `host` and `stream` |
| `GET /v1/pool/engines/:chat/stream` (WebSocket) | the warm engine's input and output; 404 `not_warm` when it was closed |
| `DELETE /v1/pool/engines/:chat` | closes that chat's engine |

- **Sticky.** A chat goes back to the last host it ran on whenever that host is live and has room, whether or not its
  engine is still warm there, because the host keeps the chat's folder (below). It moves only when that host is full,
  draining or gone, and then starts cold on the host with the most memory to spare. `GET /v1/pool` counts `returns`:
  `lastHost`, `moved` and `firstPlace`. A caller keeps the route from `open`, and on `not_warm` opens again once.
- **Scale.** Out by one host when every host has been above 80% memory for 2 minutes, or when no host can take a chat
  because every engine on it is in a turn; in by draining one host that has been below 30% for 15 minutes, removed
  once none of its engines is in a turn. Never fewer than one host while any chat has an engine, never more than
  `POOL_HOSTS_MAX` (4).
- **Quiet.** A ready host that has held no engine (none in a turn, none warm, none held at rest) for 15 minutes stops
  and leaves the line, and the line stops checking. An engine closes 10 minutes after its last use with nothing
  attached (`POOL_IDLE_SECONDS`), so a host goes about 25 minutes after its last chat. The next chat starts one host
  and waits for it once (7.7 to 12.2 s measured below); a host a chat is on its way to never stops.
- **New image.** At every check (30 s) the line compares the image a host runs (`inspect()`) with the Worker's `pool`
  image. A host on an older image (`older` in `GET /v1/pool`) keeps serving while a host on the new image starts
  beside it. Once that host is ready, the older one drains: it takes no more chats, warm or not, and is removed once
  nothing is attached to it, so no session is cut. A chat with a session there keeps it until the home lets go of it,
  10 minutes after its last turn. If the new host never answers, the older one keeps serving and the line keeps
  restarting the new one. `GET /v1/pool?detail=1` shows each host's `images` (`running`, `configured`). The logs say
  `[pool] <id> runs image <digest> and new hosts start <digest>`, then `[pool] drain <id>: a host on the new image is
  ready`.
- **Health.** The line checks every host's agent every 30 s. A starting host turns `live` when its agent first answers;
  a live host that misses three checks is started again and its chats start cold.
- **Cost.** Memory and disk are billed while a host runs, CPU only when used: about $0.076 an hour per idle host, plus
  $0.072 per busy vCPU-hour.

The engine command must start a program installed under `/home/dog/.laterdog-engine/cli/`; the engine's input and
output are the stream. The stream speaks WebSocket frames: binary frames from the client are the engine's input; binary
frames to the client start with `1` (output) or `2` (errors); text frames are `{ channel: "attached" }`, `{ channel:
"exit", code }`, `{ channel: "closed", reason }` (`idle`, `memory`, `disk_full`, `replaced`, `closed`), and a client
may send `{ channel: "detach" }`.

A stream opened with `?from=N` is numbered, and survives a dropped link with nothing lost, repeated or reordered. The
agent numbers every output frame from 1 (`[channel][8-byte number][bytes]`) and keeps what it sent, up to 4 MB per
engine (`LATERDOG_POOL_BUFFER_KB`), until the client confirms it with `{ channel: "ack", output: N }`; attaching again
with `?from=N`, the last frame the client read, replays everything after it. The client numbers its input the same way
(`[8-byte number][bytes]`); the agent writes each number once, answers `{ channel: "ack", input: N }`, ignores a repeat
and drops the stream on a gap so the client attaches again and resends. A numbered attach says `{ channel: "attached",
numbered: true, engine, input, missed }`: `engine` names the engine process, so a client never resumes onto a different
one; `input` is the last input frame written, so the client resends only what came after; `missed` counts output frames
already let go, which only happens when a client stays away past the 4 MB. Without `from`, frames are plain
(`[channel][bytes]`) and the output since the last attachment is replayed, as before. `POOL_CUT_SECONDS` (test pools
only) makes the agent cut each stream at a random moment 0.5 to 1.5 times that long after it attached, right after
sending output, to prove the resume under load.

### The pool agent

`pool-agent/` is a small Rust program (`laterdog-pool-agent`, a 750 KB static binary) that runs on every pool host on
port 7171 and keeps one engine per chat warm:

- **One user per engine.** Each engine runs as its own user (uid 20001 and up, no sudo) in its own scratch folder,
  `/pool/slot-N` (`home`, `work`, `tmp`).
- **Kept folders.** When an engine closes (idle, closed, exited or for memory) its slot folder, the chat's session
  included, stays on the host if it is under 256 MB (`LATERDOG_POOL_KEEP_CHAT_MB`), up to 4 GB for the host
  (`LATERDOG_POOL_KEEP_TOTAL_MB`), oldest given up first. The same chat gets the same slot back (`open` says
  `kept: true`), so the home sends only what changed. A new chat takes a slot nobody kept, and a kept slot is wiped
  before any other chat uses it. `/status` reports `kept` (chats, bytes, kept, returned, dropped). `/proc` is remounted with `hidepid=invisible`,
  so an engine sees only its own processes, never another's command line or environment.
- **One network per engine.** Each slot has its own network namespace (`ldpoolN`) joined to the host by its own
  link (`ldpN`, a `/30` in `10.202.0.0/16`), and the engine enters it before it drops to its user. Its `127.0.0.1` is
  its own, so a dev server or database an engine starts is reachable only by that engine's own processes; an nftables
  table (`laterdog_pool_net`) drops traffic between slots and from a slot to the host itself, and lets a slot out to the
  internet through the host. An engine starts only once the host's rules are loaded (`chatNetworks` in `/status`).
- **Only the home's link.** Each start of a host gets a fresh 32-byte key from its `PoolHost` object
  (`LATERDOG_POOL_KEY`, removed from the agent's environment once read); the agent answers every call, the stream
  included, only with that key in `x-laterdog-pool-key` (401 otherwise), and closes any connection whose source is an
  address of its own machine (loopback or its interface addresses) before reading a byte, so a chat's shell cannot
  reach port 7171 at all. `/status` reports both counts under `guard`.
- **Memory.** An engine's memory is the proportional set size of every process its user runs, sampled every 3 s. The
  host's use is its cgroup working set. Engines are closed least recently used first while the host is above 75% of its
  memory, and before a new engine starts when it would not fit: engines nobody is attached to go first, then engines
  the home holds at rest; an engine in a turn is never closed. When every engine is in a turn, `open` answers 503
  `host_full` and the line places the chat elsewhere.
- **Resting.** The home sends `{ "channel": "rest" }` on an engine's stream when the chat's turn ends and keeps it
  warm by its working-day rule (`server/laterdog/keep-warm.ts`); `{ "channel": "wake" }`, any input, a new attach or a
  detach ends the rest. `/status` marks each engine `resting`. The line counts resting engines as room, not load, so an
  engine at rest never makes the pool add a host: under pressure it is closed instead (`memory`), and the home opens
  the chat's engine again on its next message.
- **Idle.** An engine nobody is attached to closes after 10 minutes (`POOL_IDLE_SECONDS`).
- **Limits on an engine's own tools.** Files up to 512 MB each and a scratch folder up to 512 MB
  (`LATERDOG_POOL_SCRATCH_MB`). Every 5 s the agent measures each scratch folder outside its lock. When a folder is over
  the limit and grew by more than 1 MB since the last check, the agent stops that chat's commands, never its engine.
  Every process of the chat's user gets `SIGTERM`, and `SIGKILL` at the next check if it is still there, except the
  engine's own process groups (the relay's, and those of the relay's children) and the agent's shell. The shell that
  ran the command tells the dog the folder's size and limit, and to delete files or use `run_on_computer`. A command
  that only reads or deletes files runs to its end. Each stop is a `laterdog pool:` line in the containers logs. When
  the host's disk has less than `LATERDOG_POOL_DISK_FLOOR_MB` (1024) free, the agent closes the engine with the
  largest scratch folder (`disk_full`). Every
  shell command runs through the agent as `bash`, which stops it after 60 seconds or 512 MB of memory; package installs
  are off (`PIP_NO_INDEX`, offline package managers, no sudo). A program an engine starts without a shell is not held
  to the 60 seconds.

Measured on Nov 26, 2026 on a throwaway Worker (pool image = task image plus the agent, engine started with no
sign-in): a pool host answered 12.2 s after the start (7.7 s for the next one); the agent used 0.8 MB of memory; an
idle warm engine 113 to 177 MB (proportional, so engines that share pages count less); opening a new engine took
120 to 180 ms end to end and reopening a warm one 84 ms (33 ms inside the Worker); the stream attached in 243 ms and
the engine's first output came 85 ms after the input. Two engines closed together 121 s after their last use with
`POOL_IDLE_SECONDS` at 120; with the budget at 10% the line added a second host and each host closed its least
recently used engine (`memory`) to start a new one. The host's cost at the measured 2% to 5% CPU is $0.076 to $0.079
an hour. The 60-second and 512 MB command limits and the scratch limit were not exercised live.

`node scripts/pool-image.mjs --base <task image> --to registry.cloudflare.com/<account>/<repository>:<tag>` builds the
agent for `x86_64-unknown-linux-musl` (cargo with `rust-lld`, no other toolchain) and appends it to the task image as one
layer. `cargo test` in `pool-agent/` runs its own tests.

### The personal box

One always-on machine per person (`PersonalBox`, more once one holds `BOX_DOGS_PER_BOX` dogs) runs many dogs' commands,
engines, folder helpers and desktops, so it keeps them apart:

- **One user per dog.** The box object gives each dog its own uid (30001 and up, kept for the life of the box) and
  every command, file read and write, process stream and desktop program goes through `container/enter-dog`, which
  enters a private mount namespace and drops to that uid with no capabilities and `no_new_privs`. Inside it the dog is
  `dog` (its own `/etc/passwd` and `/etc/group`), `sudo` runs the command as the dog itself, and `/data`, `/tmp`,
  `/etc/codex` and `/home/dog/.laterdog-engine` are its own: the last is an overlay whose lower layer is the image's
  engines, owned by root and read-only, so a dog writes only its own copy and never what another dog runs. A dog's
  home and browser profile (`/home/dog/box/<dog>`, mode 700) are what is saved to storage and restored, owned by the
  dog's uid; its other places live in `/var/lib/laterdog/dogs/<dog>`, owned by root, so a dog cannot swap them.
- **Saved as it changes.** Every 10 minutes the box object asks the box which dogs' homes changed since each one's
  own last save (only the browser's own caches and locks, under its profile folders, and package and
  build caches are left out of a save; every other file is kept whatever it is named) and saves those and every dog with an open desktop, the longest-waiting first, for at
  most 10 minutes a round; a dog's home is also saved when its desktop closes and before a planned restart. A save
  counts when a dog's programs write files while its home is packed: the copy holds each file as it was read. A pack
  that could not read a file answers `pack_failed` with what the pack tool said. A save needs no room on the box's
  disk: the box packs the home straight onto its output, the box object stores that stream in 8 MiB parts as it
  arrives at `box/<person>/profiles-incoming/<dog>.<computer>.tgz`, and the copy counts only when what arrived has the checksum
  the box worked out while packing. It is then copied in parts onto the dog's own key with that checksum and the time,
  which replaces the previous save in one step, and the incoming object is removed. Daily copies and the copies kept
  before a return are made in parts too, so a packed home larger than one upload allows (5 GiB) is saved, kept and
  gone back to like any other. A home comes back the same way: the box object feeds the saved copy to the box, which unpacks
  it as it arrives into `/home/dog/box/.incoming-<dog>` and works out its checksum on the way, so the box needs room
  for the home and none for the packed copy. The home is given to the dog and moved into place only when the checksum
  is the saved one and the unpack ended well; otherwise what was unpacked is removed, the dog's computer does not
  open, and the journal line says which of the two failed. A pack is stopped after 30 minutes and an unpack after 45. When the reader of a save goes away
  mid-stream (the box object restarting on new code, a failed write to storage), the box program drops that copy and
  keeps running; a failure no step caught is written to its error output and it keeps running, because the box program
  is the box's main process and every dog's computer stops with it. The first
  save of a day first copies the previous day's last save to `box/<person>/profiles-daily/<dog>/<day>.tgz`, and the
  newest 7 of those are kept. Every start and stop of the box, each save, failed save, kept daily copy and restore
  (with the date of the copy it came back from) is written to the Worker log and to `box/<person>/journal/<day>/` in
  the same bucket, and a box found stopped names each dog's last saved copy, since work after it is gone.
  `pnpm forensics <dog>` reads that journal.
- **A computer of one dog's own.** `POST /v1/box/desktops/<dog>/promote` moves a dog's home from the shared computer
  to a computer of its own, and `.../demote` moves it back. Only the operator key may call them, and the body names
  whose dog it is (`{"person":"trial:<id>"}`, or `"registry"`; `"stop":true` ends the dog's programs first). The dog
  is saved, restored on the new computer and only then taken off the old one; while it moves every other route for it
  answers `409`. A shared computer refuses to save or serve a dog it does not hold, which is the only thing that keeps
  an older copy from replacing a newer one, so **never deploy a build from before this check while a dog is on its
  own computer**: move those dogs back first (`GET /v1/box/placements` lists them).

- **A save of only what changed.** For a person with the object `box/<person>/changes-on` in the bucket, a save
  after a dog's whole copy sends only the files that changed since it. A whole copy is packed with a list of what it
  holds (`/var/lib/laterdog-box-save/<dog>/`, kept on the box beside the checksum of that copy); a later save packs
  against a copy of that list, so each changes copy holds everything since the whole one and a home is always one
  whole copy plus at most one changes copy. A file counts as changed by the time its content or its entry last changed,
  so a file written with an old date, a moved file and a deleted one are all caught, and the list starts two seconds
  before the whole copy began. Changes are stored at `box/<person>/changes/<the whole copy's place>.<its checksum>.tgz`:
  they belong to that one whole copy by name, so replacing a whole copy leaves no changes that could be applied to the
  wrong one, and a copy of a home (a day's copy, the state kept before a return, a return itself) writes the changes
  first and the whole copy last. A whole copy is saved again when the box has no list for the stored one (a new box, a
  home that came back), when the stored one is a day old, or when the changes have grown to a quarter of it. A home
  comes back in two steps: the whole copy is unpacked into its waiting place, then the changes are applied there,
  deletions included, each checked against its checksum, and the home moves into place only after both. The box needs
  GNU tar for this; without it every save is a whole copy. `test/box-changes.test.ts` packs and unpacks for real,
  forty rounds of random work on a home among them.
- **Back to a saved copy.** `GET /v1/box/desktops/<dog>/copies` lists a dog's daily copies and the states kept from
  before earlier returns, newest first. `POST /v1/box/desktops/<dog>/go-back` with `{"copy":{"kind":"day","name":"2026-12-17"}}`
  takes the dog's home back to that copy and answers `{"went":{...}}` on a connection it keeps open. In order: it
  finds the copy and refuses one without a checksum; saves the home as it is now, keeping the chosen copy out of that
  day's rotation; copies that save to `box/<person>/profiles-before/<dog>/<moment>.tgz` (the newest 3 are kept); takes
  the home off the box only if nothing changed since the save; sets the chosen copy as the dog's latest save; and
  brings it onto the box, where the box checks its checksum. A dog whose programs run is refused with `working`
  before anything is saved, unless the request says `"stop":true`, which closes its desktop, holds its programs for
  the save and ends them before the home leaves. Any step that fails leaves the home and the latest save as they
  were, removes the copy that attempt made and lets held programs go on; if the box will not take the copy, the
  state from before becomes the latest save again. Each return and each refusal is one line in the journal. `test/box-go-back.test.ts` walks these steps from every start with each step
  failing, pairs of steps failing, and the box stopping at each step, and fails for each step left out or moved.
- **Nothing to see or reach.** `/proc` is mounted with `hidepid=invisible`. The box program on port 7070 answers only
  the box object's per-start key (`x-laterdog-box-key`) and drops any connection from inside the box. An nftables
  table drops every non-root connection to 7070, to the screens' VNC and viewer ports (5900 to 6199), and to the
  browsers' debugging ports (9300 to 9399) except a dog's own (added when its desktop opens, removed when it closes).
  Each display has its own X cookie, given only to its dog.
- **One network per dog.** Each dog has its own network namespace (`ldboxUID`, a `/30` in `10.201.0.0/16`) that
  `enter-dog` joins before anything of the dog runs, its desktop's browser and window manager included. A port a dog's
  own program opens (a dev server, a database) answers only that dog. The `laterdog_dognet` table drops traffic
  between dogs and from a dog to the box itself, so the box program, the screens' VNC and viewer ports and other dogs'
  browsers are out of reach, and lets each dog out to the internet. The box program reaches a dog's own browser port by
  entering that dog's network. Screens reach a dog's network through `/run/laterdog/x11`, each still behind its own X
  cookie.
- **Installing packages.** `sudo apt-get install`, `apt install` and `apt-get install` run `dog-apt` as the dog: it
  plans the install against the box's package lists (refreshed by the box program at start and daily), downloads only
  what the box does not already have, and unpacks it into the dog's own home (`~/.local/apt`), with a small launcher
  per command in `~/.local/apt/bin`, which is on every dog's `PATH`. Nothing is installed as root, nothing lands outside
  the dog's home, so another dog cannot see, run or change it; it is saved and restored with the dog's home (the
  download cache is left out). `apt list --installed` and `apt-get remove` cover the dog's own packages. `npm -g`
  installs into `~/.local` and `pip install --user` is allowed. Packages that need their install scripts to run, or a
  service started as root, are not supported.
- **Shared tools.** `POST /v1/box/shared/tools` `{ manager: "apt" | "npm", packages }` installs listed tools once for
  every dog on every one of the person's boxes, from a fixed list in `container/box-shared.mjs` (command-line tools such
  as jq, ripgrep, ffmpeg, pandoc, gh; npm tools such as typescript and pnpm). apt tools go onto the box itself as root,
  npm tools into `/opt/box-shared`; both are read-only to dogs and on every dog's `PATH`. The box object keeps the list
  and installs it again when a box starts. Dogs ask for it with the `box_share` tool's `install_tool`.
- **Shared sign-ins.** `POST /v1/box/desktops/:dog/share-login` `{ site }` copies that one site's cookies (the site and
  its subdomains) from the dog's browser profile to every other dog's on the same box, closing their open desktops first
  so the sign-in takes, and records the site so a dog that joins later gets it when its browser first opens. Nothing
  else of the dog's crosses. The home calls it only after the person taps Allow on a card for that dog and site, whatever
  the dog's approval setting (`box_share` with `share_login`, `server/laterdog/box-shared-logins.ts`).
- **Retiring old computers.** Every day at 12:17 UTC (`triggers.crons`) the Worker deletes a dog's own computer once its
  whole state has moved to the box, the stored package matches the move record, it has slept untouched for 14 days since
  the move (`GET /v1/box/retirement` reports the same check), and the dog is placed on the box. `RETIRE_DAILY` is
  `delete`, `report` or `off`; `RETIRE_DAILY_MAX` caps deletes per day (10); dogs in `RETIRE_KEEP_DOGS` keep theirs. Each
  delete records its retire claim first, as an API delete does, and the package stays in storage. Every run logs one
  `[retire-daily]` line per person and one per computer it held back, with the reason.
- **Moving to a new box program.** A box started by an earlier version (no key), on an older image or on a smaller machine restarts on its
  next use. It first sends each dog's changed working folder files to its home, because a restart does not bring the
  working folders back. It then holds every dog's programs (`SIGSTOP` to each dog's user), so no file changes under
  the save, saves each dog whose home changed since its own last save, and sends the folder files again for what
  changed meanwhile. Four dogs send at once, and each of the two passes starts no new send after three minutes. It
  restarts when every save and every send succeeded. When one fails, or the box does not say which dogs are on it, it
  restarts nothing: the dogs' programs go on, the log and the journal say `keeps running and does not restart` with the
  dogs concerned and how full the box's disk is, and the next use after 30 minutes tries again. A box going to sleep
  does the same. A save that fails keeps the box for as long as it fails. Folder files that cannot be sent keep it
  until each such dog's send has failed four times, each within six hours of the one before; the box then restarts or
  sleeps without them and the journal names the dogs (`files-left`). The box packs one dog at a time, and the 10-minute round leaves its saves for the next round while a
  restart is saving. A failed save's line names the disk's use as well.
- **Machine size.** A box runs on `standard-4` (4 vCPU, 12 GiB). Engines are processor-bound while they start: on a
  test home with 20 stand-in dogs running their engines on one box (Nov 29, 2026), each dog's first reply took 88 to
  103 s on `standard-3` (2 vCPU) with the box program before or after per-dog networks, and later replies 8.6 to 12 s;
  on `standard-4` the first reply took 44 s and later replies 2.1 s.

- Room on the box's disk. Every dog used since the box started has its home on the box, and a save needs room for the packed copy. Every five minutes the box object reads the disk; once it holds 60% or more, the homes of resting dogs leave the box, the oldest copy first, until it holds under 45%. A dog rests when it has not used the box for half an hour, has no desktop open and no program running, has a copy in storage, has no file changed since that copy, and has had its changed working folder files sent to its home (a dog whose send fails keeps its home on the box); the box checks the programs and the files again in the same step that moves the home away. A use that arrives while a home is leaving waits for it, and the home comes back from its copy at that use. The log says `made room: took the homes of N resting dogs off the box`, or, at most every half hour, that the disk is full and no home can leave, with the reasons.

`node scripts/box-image.mjs --base <task image> --to registry.cloudflare.com/<account>/<repository>:<tag>` builds the
box image: the task image (desktop plus the pinned engines) with one appended layer holding `box-agent.mjs`,
`box-shared.mjs`, `box-pack.mjs`, `box-answer.mjs`,
`enter-dog`, `dog-start`, `dog-sudo`, `dog-apt` with its `apt`/`apt-get` launchers, `dog-env.sh`, and nftables and
iproute2, unpacked from Debian packages checked against pinned sha256 sums. `scripts/pool-image.mjs` adds the same
network packages to the pool image.

#### The save rules, checked in every order

`src/save-model.ts` states the rules above as a small model: dogs write files, whole saves and saves of changes
start, store their copy and note it on the computer as two separate steps, a deploy cuts a save between any two of
them, the disk fills, a new image asks for a restart, homes rest and come back. `test/save-model.test.ts` walks every
order of those events up to a bound (two dogs, two writes each, two cut saves, two restarts: 201,224 states in about
two seconds; and one dog writing three times, so a second whole copy lands under older changes) and fails if a home
ever leaves the computer holding work its copy lacks, or a save that ran to its end keeps nothing. Nine faults stay
planted in the model as switches, among them the four that cost dogs files on 2026-12-18 and the two a save of changes
could make (changes applied over a whole copy they were not made over, and a list trusted without the stored copy's
checksum), and the test fails unless each one is caught with the short story of events that leads to it. The model checks the
rules, not the shell and Rust that carry them out; the restart rule `restartMayGo` is the one function both run.
A change to when a home may leave the disk goes into the model first.

### MCP

`POST /mcp` is the same computers and decisions as nine MCP tools (`computer_list`, `computer_create`, `computer_wake`,
`computer_sleep`, `computer_screenshot`, `computer_action`, `computer_exec`, `computer_viewer_link`, `decide`): JSON-RPC 2.0 over
Streamable HTTP, one JSON answer per POST, no streaming. It takes the same bearer keys as `/v1/computers`, reaches the same
handlers (`src/mcp.ts` calls `listComputers`, `createComputer`, `computerRequest` and the decision code), and so keeps their
scoping and limits. `src/mcp-tools.ts` holds the tool definitions and the argument check, with no imports, so the desktop's
local MCP server reuses them. See [docs/laterdog/computer-tools.md](../../../docs/laterdog/computer-tools.md).

### Environment for one command

`env` is an object of names to string values, such as `{ "ANTHROPIC_API_KEY": "…" }`. It is laid over the base
environment (`DOG_ENV` in `src/computer.ts`) for that one command. Children it starts, including ones it detaches with
`setsid -f`, inherit it as usual in Linux (not seen live yet). The next command does not see it. The rules, each refused with 400 `invalid_env`:

- names match `^[A-Z_][A-Z0-9_]*$`;
- at most 32 entries;
- each value is a string of at most 16 KiB (16384 bytes of UTF-8), without NUL;
- `HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `DISPLAY`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` cannot be
  set, and neither can a name that changes how a shell or a program starts: `ENV`, `SHELLOPTS`, `PS4`, `IFS`,
  `GCONV_PATH`, `LOCPATH`, `NLSPATH`, `GLIBC_TUNABLES`, `SHLVL`, `SSH_CLIENT`, `SSH2_CLIENT`, or one that starts with `LD_`, `BASH`, `LIBMOUNT_` or
  `LIBBLKID_`. A command can still set any of them itself. `LANG`, `TZ` and `NO_AT_BRIDGE` can be set.

The Worker never stores the values, never logs them, and never puts them in an error. Error messages do not repeat
names that were refused either, only the reserved list. If the container refuses the command, each value is replaced
with `[redacted]` in the error and the log line, both as written and JSON-escaped. A command that prints a value (`env`,
`echo $ANTHROPIC_API_KEY`) returns it in `stdout` like any other output, and processes inside the computer can read it
from `/proc`.

### Service binding

Other Workers on the same Cloudflare account can call the API through a service binding to the named entrypoint
`ComputersApi`, so no API key moves between Workers. The caller declares:

```jsonc
"services": [{ "binding": "COMPUTERS", "service": "laterdog-computers", "entrypoint": "ComputersApi" }]
```

and calls `env.COMPUTERS.fetch("https://cloud.later.dog/v1/computers", …)`. It serves the
same `/v1/...` API as the public route and acts as the owner. It skips the bearer key check, and ignores any
`Authorization` header (a trial key is not a trial there). It still refuses a request with an `Origin` header (403
`browser_origin`). `/healthz` answers; any other path outside `/v1/` answers 404 `not_found`, so desktop links and the
trial page are served only on the public route. Desktop links are signed for the request URL's origin, so use the
public base URL as above, or the link will point at the wrong host. `wrangler.jsonc` needs no change for the
entrypoint: wrangler reads `exports` entries for entrypoints only to configure caching, and a binding names any
exported `WorkerEntrypoint` class (read in wrangler 4.149's code, not seen in a deploy).

```sh
API=https://cloud.later.dog/v1
AUTH="Authorization: Bearer $(cat ~/.laterdog/computers-key)"
id=$(curl -s -X POST -H "$AUTH" -H 'content-type: application/json' -d '{"name":"Rex"}' "$API/computers" | jq -r .computer.id)
until [ "$(curl -s -H "$AUTH" "$API/computers/$id" | jq -r .computer.state)" = running ]; do sleep 2; done
curl -s -X POST -H "$AUTH" -d '{"command":"setsid -f chromium https://example.com >/dev/null 2>&1"}' "$API/computers/$id/exec"
curl -s -H "$AUTH" "$API/computers/$id/screenshot" > screen.jpg
curl -s -X POST -H "$AUTH" "$API/computers/$id/desktop" | jq -r .url
```

### Driving the desktop

Commands see the desktop's display and session bus, so ordinary X tools work: `xdotool mousemove 640 400 click 1`,
`xdotool type 'hello'`, `xdotool key ctrl+l`, `xdotool getactivewindow getwindowname`, `xclip -selection clipboard -o`.
Start long-running apps detached, with their output redirected: `setsid -f chromium https://example.com >/dev/null 2>&1`.
A background app that keeps the command's output open is killed when the command's timeout ends.

## Waking and readiness

A start has 5 minutes. A start that follows one which needed all of them has 30, from the same save, so a restore that
is only slow gets to finish, and its `lastStart` says `patient: true`. If the longer start fails too, the next has 5 again.
A free trial computer always has 5.

A computer goes `starting` → `running` → `desktopAvailable: true`:

1. **`starting`**: the container was placed. The Durable Object's alarm polls every 250 ms. A poll opens a WebSocket to
   websockify on port 6080 and waits for the RFB banner (`RFB 003.008`). That proves the display, x11vnc and websockify
   are all up, and it costs one short connection instead of a `bash` exec.
2. **`running`**: the screen answers. A viewer can connect and the API accepts commands. `desktopAvailable` is `false`.
3. **`desktopAvailable: true`**: the desktop is drawn. `src/ready.ts` (`DESKTOP_SCRIPT`) runs one short command as `dog`
   every 250 ms: the panel and desktop windows are visible, the panel windows hold pixels, and the middle of the
   screen is not a flat colour (a crop through `scrot` is larger than a threshold). A window that is mapped but not yet
   painted shows a black strip, which is what the old check (windows only) let through. If the windows are up but never
   paint, it gives up after 3 seconds; if they never appear (a dog changed the panel), after 30 seconds from `running`.
   Both are logged.

What waits for the desktop: `computer_wake` (MCP) keeps polling until `desktopAvailable` is true (30 s, then
`ready: false`), and a screenshot, over the API or MCP, waits up to the same 30 s so a dog never sees a half-painted
screen. Commands (`exec`), files and the viewer do not wait: shell work does not need the desktop, and the viewer is
the person's own view of it. The API list (`GET /computers`) comes from the registry and does not carry
`desktopAvailable`; read the computer itself.

A desktop link can be made while the computer is `starting`. The viewer page loads (it shows "Connecting…"), and the
WebSocket upgrade is held, retrying every 250 ms for up to 20 s, until the screen answers, instead of failing with 409.

Measured locally on 2026-10-14 (Colima VM on an M-series Mac, the container limited to 1 and to 0.5 CPU, `docker run`
to each step, medians of 7 boots with a warm image, milliseconds from the container starting). Cloudflare's `standard-1`
is ½ vCPU and `standard-2` is 1 vCPU, but this is not their hardware or their image pull: see Limitations.

| Step | before, 1 CPU | after, 1 CPU | before, ½ CPU | after, ½ CPU |
| --- | --- | --- | --- | --- |
| websockify answers HTTP | 1732 | 362 | 2336 | 663 |
| First RFB banner through the WebSocket (`running`) | 2403 | 1289 | 3620 | 2077 |
| Window manager up | 2648 | 1941 | 3465 | 3650 |
| Panel window mapped | 3248 | 1953 | 4431 | 3691 |
| Panel painted (`desktopAvailable`) | 4343 | 2028 | 5829 | 4685 |

Before, `running` meant the panel window was mapped (3248 ms at 1 CPU), but its content was painted 1.1 s later, so a
viewer that connected at once saw a black strip. The two changes that matter: websockify no longer imports numpy
(`container/laterdog-websockify`; its answer drops from 1.7 s to 0.36 s), and the shell starts the window manager,
panel and desktop directly instead of through `xfce4-session`, with the panel, desktop and settings daemon at `nice 10`
so the VNC path gets the CPU first. The rest is XFCE itself: at 1 CPU the window manager, panel and desktop cost about
0.9 s of CPU between them.

The Worker side of the wake path did three things. The poll went from 1000 ms to 250 ms, so a boot is noticed on
average 375 ms sooner. The poll is one WebSocket instead of a `bash` exec plus an HTTP fetch (about 150 ms of the
README's measured exec round trip per poll). And `running` no longer waits for the painted desktop. Modelled from the
timeline above, not measured through the Worker: at 1 CPU the old check said `running` at the first 1 s tick after the
panel window appeared, about 4.0 to 4.3 s after start; the new one says `running` at about 1.3 + 0.25 s, and
`desktopAvailable` at about 2.0 + 0.25 s.

## noVNC as static assets

The viewer page imports noVNC from `/novnc/1.6.0/core/rfb.js`, served by Workers Static Assets from
`third_party/novnc/public` (`assets.directory` in `wrangler.jsonc`), not through the Durable Object and the container.
The path has no token and the version is in it, so `public/_headers` gives every file `Cache-Control: public,
max-age=31536000, immutable`, and the page lists all 52 modules in `<link rel="modulepreload">` so the five levels of
imports load in one round trip. The files are Debian's noVNC 1.6.0, unmodified, with their licence notices;
`test/novnc.test.ts` checks that the list in `src/novnc.ts` is exactly the import graph of `rfb.js`. The container still
serves its own copy on port 6080 for `http://localhost:6080/vnc.html` in local tests. The old route
`/desktop/<id>/<token>/core/...` is gone.

## The desktop

A computer starts with a normal XFCE desktop: a panel at the top (Applications menu, window list, tray, clock) and a
dock at the bottom, always visible, with three launchers: **Browser** (Chromium, first, with its own icon and the name
"Browser"), **File Manager** and **Terminal**. The terminal, files and the Applications menu are all there.

Nothing in the desktop can end the session or take the screen away. Each of these is a choice, listed so it can be
undone:

- No session manager. `xfce4-session` is not installed, so there is no Log Out, Shut Down, Restart, Suspend, Hibernate
  or Lock to reach: `xfce4-session-logout` and `xflock4` do not exist. The window manager, settings daemon, panel and
  desktop are started by `container/start-desktop.sh` and restarted if they exit.
- The panel's Actions menu (log out, shut down) is not on the panel. The stock dock's Show Desktop, application finder
  and directory menu are not on the dock; the workspace pager is not on the top panel (there is one workspace).
- The keyboard shortcuts Ctrl+Alt+Delete (log out), Ctrl+Alt+L (lock) and Super+P and the display key (display
  settings) are removed (`container/xfce-system/xfce4-keyboard-shortcuts.xml`, the stock file minus those lines).
- Display Settings is not in the Settings menu or the Settings Manager (`xfce-display-settings.desktop` is deleted),
  because changing the resolution of the virtual screen can break the viewer, which expects 1280×800. There is no screensaver, lock or power manager
  package. Xvfb runs with `-s 0 -dpms` so the screen never blanks.
- The x11vnc launcher is not in the menu (starting a second VNC server would not help anyone).
- Not restricted: the terminal, `sudo`, the file manager, the other settings (appearance, keyboard, mouse, panel, window
  manager and its tweaks, the settings editor), and Chromium. Window Manager Tweaks has a compositor switch; xfwm4 is
  started with compositing off and nothing stops someone turning it on.

The dogs' tools do not depend on any of it: `exec` runs `bash -lc` as `dog` and talks to the X server directly (`xdotool`,
`scrot`, `xclip`), and the readiness and screenshot commands need only the panel, the desktop and Xvfb.

### Reading desktop apps

Off unless the Worker variable `DESKTOP_TREE` is exactly `true`. A computer started with it on runs the desktop's
accessibility bus, leaves `NO_AT_BRIDGE` unset for desktop apps, and lets `container/desktop-tree.py` list the controls
of the app in front: role, name, state and position, at most 200, never what a password field holds. The server side is
`server/laterdog/desktop-tree.ts` (the `desktop_read` tool), which conversations offer only when `features.desktopTools`
is exactly `true`. Without the variable the reader answers `off` and no accessibility process runs.

A control gets no point and is marked `covered` when the X window on top at its centre is not its own window: under a
dialog, behind another app, or in a minimised window. Its own open menu does not count as covering it.

- A computer gets the reader with the image: a new computer, or `POST /computers/:id/update` for an existing one. The
  variable is read at every start.
- Only computers of their own are covered. On the personal box, the box agent starts each dog's screen itself, sets
  `NO_AT_BRIDGE=1` and starts no accessibility bus, so the reader answers `off` there.
- Not listed: web pages (the page tools read those), what an app draws itself, such as the files in the file manager's
  icon and compact views (its list view names them), and apps that do not speak AT-SPI.
- `node scripts/prove-desktop-tree.mjs` builds the image with Docker, reads a file manager, a terminal and a password
  field in it, clicks reported points, and checks that nothing runs with the switch off.

## The task image

`node scripts/task-image.mjs --to registry.cloudflare.com/<account>/<repository>:<tag>` builds the image short-lived
task machines start from: the desktop image this Worker pins plus one appended layer holding the engine CLIs at
`/home/dog/.laterdog-engine/cli/<engine>-<version>`, the paths the machine's prepare step checks, so a turn skips the
install. The versions are the home image's `CLOUD_HOME_ENGINES` pin, read from the root `Dockerfile` or, with
`--home-image <ref>`, from a built home image's history. It needs no Docker: pnpm installs the Linux x64 glibc packages
into a staging folder, `tar` writes the layer owned by `dog`, and `crane append` pushes it (sign in first with
`wrangler containers registries credentials registry.cloudflare.com --push --pull --json`). `--engines
claude-code,codex,antigravity` adds the pinned Antigravity release; `--gemini <version>` adds Gemini CLI; `--measure`
counts the unpacked bytes of every layer.

Measured on Nov 26, 2026 (Claude Code 2.1.316 and Codex 0.163.0): the layer is 758 MB unpacked, 310 MB compressed; with
the 1.42 GB desktop image the root filesystem is 2.18 GB. A `small` (standard-1) computer from it was running in 15.9 s
with 6.1 GB of 7.5 GB free; `xlarge` (standard-4) in 13.2 s with 18 GB of 19 GB free. Both CLIs answered `--version`
and their first run without a sign-in. Antigravity 1.1.1 would add 2.0 GB unpacked, about 3.8 GB left on standard-1
by the same count.

## What survives sleep and wake

Sleep takes a snapshot of the disk, not of memory; wake starts the container from it, so the desktop starts fresh.
Before it syncs and snapshots, `DogComputer.sleep()` asks the dog's Chromium to quit (`SIGTERM`, then waits up to 6 s;
`src/quit-browser.ts`), so Chromium writes its cookies and its session to disk. A Chromium that does not quit in time
is logged and the computer sleeps anyway. `container/chromium-flags` adds `--restore-last-session`
to every windowed `chromium`, so the Browser icon, or any windowed `chromium` a dog starts, reopens the last session. A
headless `chromium` gets neither that flag nor the shared debugging port: Chromium 156 never runs `--dump-dom`,
`--screenshot` or `--print-to-pdf` when it is told to restore a session, so a headless run from a shell hung until it
was killed. The managed policy no longer sets `RestoreOnStartup` for the same reason.

Checked locally with `docker commit` of a running computer (a disk-only snapshot of live processes), then a new
container from it, with no wait between setting the cookie and the snapshot:

- Files in `/home/dog` and everywhere else on the disk survive.
- Chromium's profile survives, and with the quit and the policy two tabs that were open came back on a click of the
  dock's Browser icon, and a page saw both the persistent and the session cookie. Before the quit, a cookie set 8
  seconds before the snapshot was lost (Chromium flushes about every 30 seconds).
- Other windows do not survive: the terminal and the file manager are closed after a wake and nothing reopens them.
  That would need an XFCE session manager saving its session, which this desktop deliberately does not have.
- A restored tab shows what it showed (it is not reloaded until used), so a page may look older than its cookie.
- A computer created from an older image has no policy: it restores only with `chromium --restore-last-session`.

The policy also keeps Chromium clean for someone who has never seen it: no "unsupported command-line flag"
bar (`CommandLineFlagSecurityWarningsEnabled` false; `chromium-flags` still adds `--no-sandbox` where the engine refuses
user namespaces, which Docker does and Cloudflare does not), no "Sign in to Chromium" prompt (`BrowserSignin` 0, sync
off), no default-browser question, no promotional tabs, and no usage reporting.

## A tidy computer

later.dog's server keeps a dog's computer tidy through DevTools on `127.0.0.1:9339` and one command at the end of each
turn (`server/laterdog/tab-keeper.ts`, `cloud-tabs.ts` and `computer-upkeep.ts`). The image adds only a cap on
Chromium's disk cache.

- **One tab per dog.** `open_url` and `page_open` open the page in the dog's own tab, the one it used last, or in a
  blank tab on screen. They open a new tab only when the dog asks for one (`new_tab`, for two pages side by side) or has
  no tab of its own yet, and never take over the person's tab, a page kept open or another working conversation's tab.
  Without DevTools and Node on the computer, `open_url` falls back to `xdg-open`, which opens a new tab.
- **Closed when the turn ends.** When a turn that used the computer ends, the server closes every tab that turn opened,
  except the one on screen and pages the dog was told to leave open (`keep_open`). Nothing closes while the person
  has control or a request for their help is open; the five-minute sweep closes what was left once they hand it back,
  and the tabs of conversations that were closed, deleted or idle for six hours. A turn that did not use the computer,
  or only looked at its screen, sends it nothing, so it still goes to sleep on time.
- **At most four tabs.** After every call that can open a tab, past four the oldest idle tab a dog opened closes first,
  then tabs nobody is known to have opened. Tabs the person opened while they had control, pages kept open and the
  tab on screen never count against them.
- **A lean machine.** In the same command as the turn-end tab listing, a later.dog computer empties Chromium's cache
  folders once they pass 256 MB (through DevTools while Chromium runs, so open pages stay), removes downloads older
  than a day and partial downloads older than an hour, the dog's files in `/tmp` untouched for a day and crash reports
  older than a day, and stops a process of the dog's that has kept half a CPU or more busy for 30 minutes. It never
  stops the desktop, Chromium or a `run_on_computer` job.
- **The image.** `container/chromium-policy.json` sets `DiskCacheSize` to 100 MB, so the cache stays small between
  turns too and adds little to a sleep's snapshot. Chromium reads the policy when it starts. A computer gets it with
  the next image: a new computer, or `POST /computers/:id/update` for an existing one. A computer on an older image
  keeps the end-of-turn trim.

A dog's screen on the shared computer follows the same tab rules, under its own entry (`screen:<dog>`) in the server's
tab ledger (`server/laterdog/box-tabs.ts`). Its browser restores its last session each time the screen opens, so a tab
left open there would come back every time. These rules are added:

- **Beside the screen.** The server looks at the browser and closes tabs with `POST /box/desktops/:dog/exec`, which runs
  next to the screen. It asks only for a screen that is already open, so tidying never opens one, keeps one awake or
  uses one of the screens everyone shares. The browser's port is read from the browser's own command line.
- **When it opens.** The moment a screen opens, everything left from before closes except the tab on screen, the
  person's tabs and pages kept open. The picture of the screen that later.dog shows waits for it, so it never shows the
  old tabs. The same look happens when the person joins an open screen, ten seconds after they leave one, and once for
  every open screen when the server starts.
- **The person's tabs.** The server counts the person's key and mouse presses as they pass through. A tab that appears
  while they are pressing is theirs: it stays, for up to a week unused. While they are using the screen nothing closes
  except a working dog's own oldest tab past four, and nothing at all while they have control. The tab on screen is read
  again on the computer in the same command that closes the others, so a tab the person has just switched to stays.
- **Pages kept open.** At most eight, only while their conversation is there and open, for up to a week unused.
- **Scripts.** A turn of a dog that works on the shared computer is always followed by a look, so tabs its own scripts
  opened close too.

The upkeep command (downloads, `/tmp`, busy processes) does not run there.

## The idle policy (cost is the point)

Activity is any API call that uses the computer (exec, files, screenshot, desktop link, wake) and any traffic from an open
viewer. Reading a computer's state with `GET` is not activity. The `DogComputer` alarm checks at least every five minutes:

- An open viewer or a running request keeps the computer awake.
- Otherwise it sleeps (snapshot, then stop) after `IDLE_SLEEP_MINUTES` (default 10) without activity.
- Whatever happens, it sleeps after `MAX_AWAKE_HOURS` (default 8) awake, even with a viewer open. This catches a forgotten
  tab.
- The platform's own inactivity timeout is the idle time plus 45 minutes. It is a backstop in case the alarm cannot run.
  That stop takes no snapshot.

There is no cap on how many computers exist; every dog gets its own. Both are `vars` in
`wrangler.jsonc`. The rules are unit tested in `test/idle.test.ts`. The first two were also seen working live (see
Measured).

## Included services and their allowances

Plan and owner keys (`ldt_…`) may use later.dog's included AI, voice, dictation and typing suggestions. Trial and free
home keys may not: they are answered 403 `own_key_required`, `GET /v1/trial` says `ownKeyRequired`, and only room
routing and screen checks stay included for them. A deployment that wants to pay for its free keys sets
`AI_FOR_FREE_KEYS` to `1`; the limits below then apply to them. Each included service has a daily
allowance per key and one for all keys together, reset at midnight UTC and kept in `TrialRegistry`.

- Chat (`POST /v1/ai/chat/completions`): DeepSeek V4.1 Flash on Workers AI (`@cf/deepseek-ai/deepseek-v4.1-flash-1214`, `TRIAL_AI_WORKERS_MODEL`) first, xAI Grok when it does not answer. Cloudflare retired `@cf/deepseek-ai/deepseek-v4.1-flash-1017` on 2026-12-28 and the earlier Workers AI model K2.6 on 2026-11-20. A free
  trial key gets 300,000 tokens a day, a home or plan key 1,500,000, and all keys together 100,000,000. Before calling a
  model the Worker reserves the request's estimate: its JSON size divided by 3 (an inline image counts as 2,000 tokens,
  not its base64 text) plus `max_tokens`. When the answer's usage arrives it keeps only what was used, or the whole
  reservation if no usage is reported; when no model answers, it gives the reservation back. Concurrent calls therefore
  cannot overshoot the allowance.
- Bodies over 1 MB get 413 `too_large`. Prompts over 100,000 tokens get 413 `prompt_too_large`, measured as the
  request's JSON size divided by 4 (inline images still 2,000 each): the same bytes-per-token the desktop uses before it
  compacts a chat at 80% of the free models' 100,000-token window, so a chat compacts well before it reaches the cap. The
  reservation keeps the stricter divide-by-3. Output is capped at 32,000 tokens on the Workers AI models, enough to
  write a large file in one step, and at 8,000 tokens on Grok and Claude.
- Each free model thinks as much as the person chose. `reasoning_effort` on the request is passed on when that model
  takes the level (`shared/free-models.ts`, checked against Cloudflare's catalog): DeepSeek V4.1 Flash takes `none`,
  `low`, `high` and `max`, GPT-OSS 120B `low`, `medium` and `high`, and Qwen 3.8 27B
  `none`, `low`, `medium` and `xhigh`. Without one, DeepSeek answers without thinking and the others at their own
  default (GPT-OSS `medium`, Qwen `xhigh`); GPT-OSS cannot stop thinking. A request for a removed model (GLM 5.3) is
  answered exactly as one for DeepSeek, without its level. Grok answering in their
  place is never sent the level.
- Message content is text or inline images: `image_url` parts whose URL is a base64 `data:` URL of a PNG, JPEG, WebP
  or GIF, which is all the desktop sends. Image links (`https://…`), audio, files and other part types get 400
  `invalid_request`, so no model fetches anything the estimate did not count. Every image counts as 2,000 tokens, so
  more than 50 images in one request get 413 `prompt_too_large`.
- When no model answers, the Worker says which ones failed and why, in one plain line: 503 `busy` only when every
  model that was tried was at capacity, otherwise 502 `upstream_failed`, for example "The free models did not answer:
  Cloudflare retired @cf/… on 2026-11-20 (5028); Grok refused the request (400)." The home shows that line instead of
  calling the model busy. An answer carries `x-ai-engine` (`workers`, `grok` or `anthropic`), and one that came only
  after another model failed is logged as "chat answered by grok after: …".
- Tool schemas sent to Grok keep only regular expressions every JSON-schema reader takes: a bare `[` inside a
  character class is escaped, and a `pattern` (or `patternProperties` key) with lookaround, backreferences or named
  groups is left out. The home still checks every tool call against the original schema.
- `GET /v1/ai/models` (a key or a chat grant) answers whether the configured Workers AI models (the standing chat model, selectable chat choices, typing, speech, transcription and decisions) are still in Cloudflare's catalog and their planned retirement dates, if any: `{"workers":{"model":"…","listed":true,"retiresOn":null},"models":[…],"grok":true}`. Homes ask once a day and write a warning to their log when any model is gone or has a date.
- Asking for a `grok…` model sends a home or plan key to Grok first, from its own allowance of 200,000 Grok tokens a day
  (20,000,000 for all keys). When that is used up, the request goes to the Workers AI model. A free trial key's Grok pick goes to the Workers AI model;
  it reaches Grok only when the Workers AI model does not answer. `TRIAL_AI_FIRST` set to `xai` still puts Grok first for everyone.
  Grok used as the Workers AI model's fallback, or first through `TRIAL_AI_FIRST`, is charged to the chat allowance above, not to the
  Grok allowance, so the 20,000,000 Grok total covers only Grok picked by name.
- Claude Haiku first (`src/anthropic.ts`), off by default. With `ANTHROPIC_FIRST` set to `1`, chat that did not pick a
  `grok…` model goes to Claude Haiku 5.5 (`claude-haiku-5-5`, or `TRIAL_AI_ANTHROPIC_MODEL`) first, then the order
  above (the Workers AI model, then Grok). It goes through the AI Gateway's `anthropic` provider at `v1/messages` with no
  `x-api-key`, so the gateway adds its stored Anthropic key (BYOK, stored under the `default` alias), and with
  `cf-aig-no-wholesale: true`, so a missing key is a 400 that falls through to the Workers AI model, never Unified Billing. The Worker turns the OpenAI request into a Messages
  request and the answer, streamed or not, back into OpenAI chunks with tool calls and one final usage, so the desktop
  sees the same contract. Thinking is off (an OpenAI client cannot hand thinking blocks back with tool results), the
  prompt is cached (`cache_control`), and `temperature`, `top_p` and `seed` are dropped because Haiku 5.5 refuses
  anything but their defaults. `reasoning_effort` becomes `output_config.effort`. Requests it cannot carry faithfully
  go straight to the Workers AI model without calling Claude: a last assistant turn (prefill), a system message after the first turn,
  non-function tools, tool names outside `[A-Za-z0-9_-]{1,128}`, unparseable tool arguments, image links, or
  `response_format` `json_object`. Tool-call ids Claude would refuse (the earlier model wrote ids like
  `functions.computer_list:0`) are rewritten the same way on the call and on its result: characters outside
  `[A-Za-z0-9_-]` become `_` and a short hash of the original id is added, so conversations it started still reach
  Claude. A streamed tool call Claude gave no input arrives with `{}` as its arguments. A streamed Claude answer
  that has not started within 20 seconds (`cf-aig-request-timeout`, which counts to the first byte) falls through to
  the Workers AI model; an answer that is not streamed gets 120 seconds. A Claude error, an
  empty answer or a refusal before any text falls through to the Workers AI model; a refusal after text ends the stream with
  `finish_reason` `content_filter`. Tokens count against the same chat allowance, and also against
  `ANTHROPIC_TOKENS_PER_DAY` (40,000,000 by default), one daily total of Claude tokens for all keys together.
  When that total is used up, Claude is skipped and the Workers AI model answers; `0` turns Claude off without a flag change. That
  total and the gateway's per-provider spend limit are what cap the Anthropic bill. `pnpm run eval:haiku` replays recorded chat, tool and computer turns against
  Kimi and Claude and fails unless Claude matches Kimi on every turn and the run is valid (see Checks).
- Every key gets 60 requests a minute (`INCLUDED_LIMIT`) across chat, speech, dictation, decisions and usage reads.
  An owner's key (`OWNER_KEY_SHA256S` or an owner home) goes on past that, up to 600 a minute (`OWNER_LIMIT`): a guard
  against a runaway loop or a stolen key that the owner's own work does not reach. Whether a key the per-minute limit
  holds back is an owner's is asked from `TrialRegistry` once in five minutes per key.
- When the rate limiter (`INCLUDED_LIMIT`, `TRIAL_FORM_LIMIT`) cannot be reached, chat, speech, dictation and trial
  starts are refused with 429 rather than allowed. Decisions, typing suggestions and the computers API stay open.
- Speech (`POST /v1/voice/text-to-speech/:voice`) runs on Aura-2 (`@cf/deepgram/aura-2-en`), 10,000 characters a day
  per key and 400,000 for all keys. ElevenLabs (Flash v2.5) is used only when `ELEVENLABS_MODE` is `byok` (the AI
  Gateway adds its stored ElevenLabs key, so the Worker sends no `xi-api-key`) or `secret` (the Worker sends its
  `ELEVENLABS_API_KEY` secret), and `ELEVENLABS_CHARS_PER_DAY` is above 0, and only for keys on the $10 plan: trial
  and free home keys always get Aura-2. Each plan key gets `ELEVENLABS_PLAN_CHARS_PER_DAY` ElevenLabs characters a day
  (1,000 when unset; `0` or anything that is not a whole number turns ElevenLabs off), and `ELEVENLABS_CHARS_PER_DAY`
  stays one daily budget for all plan keys together on top of that. Both are reserved before each call and given back
  when ElevenLabs fails. When either is used up, or ElevenLabs answers anything but audio, the speech comes from
  Aura-2; the voice list shows the ElevenLabs labels only to plan and owner keys. `wrangler.jsonc` runs `secret` mode
  with a 100,000-character daily deployment cap (`$5/day`) and `1,000` characters per plan key (`$0.05/day`), while
  free trial and free home keys stay on Aura-2. The ElevenLabs credit is a one-time balance, so its own quota stays the hard cap.
- Spoken audio is kept in the edge Cache API for 30 days, keyed by the SHA-256 of engine, voice, format and text, because
  the AI Gateway does not cache audio. A repeat is served from the cache with no model call and no ElevenLabs
  characters; it still counts against the key's own daily characters. Responses say which engine spoke in
  `x-speech-engine` (`elevenlabs` or `aura`) and whether it came from the cache in `x-speech-cache` (`hit` or `miss`).
- Dictation (`POST /v1/voice/speech-to-text`) goes to ElevenLabs Scribe v2 (`scribe_v2`) first when `TRANSCRIBE_ENGINE`
  is `elevenlabs` and the `ELEVENLABS_API_KEY` secret is set; it is called straight at `api.elevenlabs.io`, since the
  AI Gateway takes no multipart audio. If ElevenLabs refuses, fails or times out, the same note falls back to Workers AI
  below. Responses say which engine wrote it in `x-transcribe-engine` (`elevenlabs`, `nova-3` or `whisper`). The
  Workers AI fallback runs `TRANSCRIBE_AI_MODEL`: `@cf/deepgram/nova-3` (the default) or
  `@cf/openai/whisper-large-v3-turbo`. Nova-3 is called straight, not through the AI Gateway, because the gateway takes
  no audio streams (production answered every note with 502 when it tried). Whisper turbo takes base64 audio in JSON,
  so it goes through the gateway like the other calls. Any other value means Nova-3.
- Requests go through the AI Gateway named by `AI_GATEWAY_ID` (`laterdog`), with logging off. Each call carries gateway
  metadata `{ user, tier }`: the first 16 hex characters of the key's SHA-256 and `trial`, `home` or `plan`, so spend
  limits and analytics can split by person without logging prompts. Worker logs and traces keep a 10% sample
  (`head_sampling_rate`).

## Free trials

Someone without a deployment of their own can try a computer for free: `TRIAL_MINUTES` (default 30) minutes awake,
used within `TRIAL_DAYS` (default 7) days. No card and no account. Trials stay off until `TRIALS_ENABLED` is `"true"`
and the Turnstile keys and `TRIAL_NETWORK_KEY` are set (see Turning on free trials).

How a trial starts:

1. later.dog makes a trial key, `ldt_` and 43 random base64url characters, and keeps it. It opens
   `/trial?claim=<the key's SHA-256, lowercase hex>` in the person's browser. Only the digest passes through the
   browser, so a copied link does not give anyone the trial.
2. The page shows a Cloudflare Turnstile check. Once it passes, the page posts the form back to `/trial` by itself
   (**Start free trial** is the same post, for a check that needs a second try). The answer page says the trial has
   started and opens `laterdog://trial`, which brings later.dog to the front; the app then moves the dog to the free
   cloud computer and starts it.
3. The Worker checks, in order: the form came from its own page (`Origin`), it is a small URL-encoded form, the claim is
   well formed, the country is allowed (`TRIAL_COUNTRIES`; empty means everywhere), the network can be identified, and
   Turnstile's siteverify accepts the token for this hostname, the action `trial` and this claim. A token solved for
   another claim is refused.
4. `TrialRegistry` starts the trial and the page says so. later.dog then calls the API with the key as its bearer.
   Sending the form again is harmless: the page answers with the minutes left.

What a trial may do:

- One computer at a time, size `standard`.
- A trial key sees only its own trial's computers. Anything else answers 404.
- Minutes count while a trial computer is starting, awake or going to sleep. Asleep costs nothing.
- A trial computer sleeps after `TRIAL_IDLE_SLEEP_MINUTES` (default 5) without activity, and as soon as the minutes run
  out, even with a viewer open. Waking needs at least a minute left. If the snapshot fails when the minutes run out, the
  computer tries again every five minutes. Ten minutes after the end it is stopped without a snapshot and shows `error`.
- When the trial expires, its computers are deleted. If a deletion fails, `TrialRegistry` tries again an hour later.

Home and plan keys use the same `ldt_` form and the same metered minutes, but none of the trial limits above:

- A later.dog Cloud home's key comes from `POST /v1/homes/grant`, which only the service binding answers. Each dog on
  the home gets its own computer, of any size, and creating or waking one works even while `TRIALS_ENABLED` is off.
  Its computers sleep after `IDLE_SLEEP_MINUTES`, not `TRIAL_IDLE_SLEEP_MINUTES`. The grant lasts 90 days; asking again
  with the same claim pushes the end out to 90 days from now and refills the minutes, so the key and its computers
  carry on. The answer carries `home: true`; a home keeps asking with the same key until it sees that, so homes granted
  before this change become home grants on their next upkeep. A home that is never renewed ends like a trial and its
  computers are deleted.
- A key with a paid later.dog Cloud plan (active, or canceled and still in its paid period plus `PLAN_GRACE_DAYS`) gets
  the same: a computer for every dog, any size, the deployment's idle time.
- A computer made before its key was a home or plan key moves to the deployment's idle time the next time it wakes.

Who gets one:

- `TRIALS_PER_NETWORK` (default 2) trials per network per `TRIAL_DAYS`: per IPv4 address, or per IPv6 /64. The Worker keeps an HMAC-SHA256 of the
  network (secret `TRIAL_NETWORK_KEY`), never the address, and forgets it when the window ends.
- At most `TRIALS_PER_DAY` (default 20) new trials per UTC day for the whole deployment.

| Request | Answer |
| --- | --- |
| `GET /v1/trials`, no key | `{ offered, minutes, days }`. Like the rest of the API, refused with an `Origin` header. |
| `GET /v1/trial` | `{ trial: { state, minutes, minutesLeft, expiresAt } }`. `state` is `active`, or `used_up` with under a minute left. 401 once the trial has ended, or before it starts. 404 `no_trial` for the owner's key. |
| `DELETE /v1/trial` | `{ ended: true }`. Deletes the trial's computers and ends it now. Its network stays used until the window ends. |
| `POST /v1/trials/start`, no key | Body `{ "claim": "<64 hex>", "turnstile": "<token>" }`. Starts a trial for an app that ran the Turnstile check itself, with the same checks as the page: the token must pass siteverify for this hostname, the action `trial` and this claim. 201 with `{ trial, included }`, 200 when that claim already has one, 403 `check_needed` without a token (the app then opens `/trial` instead), 403 `check_failed`, 429 when the network or the day is used up or the rate limiter is down, 502 when siteverify cannot be reached. |
| `POST /v1/trials/grant`, owner's key | Body `{ "claim": "<64 hex>" }`, the claim from a trial link. Starts that trial without the browser check and without using a network's trial or the day's count, for gifting a trial or testing the whole flow. 201 with `{ trial }`, 200 when that claim already has one, 403 `owner_only` for a trial key. |
| `POST /v1/complete`, a trial or plan key | Typing suggestions. Body `{ prefix, dog?, messages?: [{ role: "person" \| "dog", text }], phrasing?: string[] }`: the text typed so far, the dog's name, at most 6 recent messages (400 characters each) and at most 3 of the person's own phrases. It answers `{ completion, model }`, where `completion` is the next few words (empty when the model has nothing to add). It runs `TYPING_AI_MODEL` (default `@cf/ibm-granite/granite-4.0-h-micro`) on Workers AI through the AI Gateway with 20 output tokens and temperature 0.2, logs and stores no text, and counts one `completions` use per call against `COMPLETIONS_PER_DAY` (4,000) per installation. 401 without a live key, 403 with an `Origin`, 413 over 16 KB, 422 for a bad body, 429 over the day's allowance, 502 when the model does not answer, 503 without the `AI` binding. |
| `GET /trial?claim=` | The page with the check (HTML). |
| `POST /trial` | The form. It answers with a page: 200 when the trial started, else 400, 403, 413, 415, 429 (the network had a trial, or the day's trials are taken), 502 (siteverify could not be reached) or 503 (trials are off). |

The kill switch is `TRIALS_ENABLED`. Set it to `"false"` and run `pnpm run deploy:worker`. The page then answers 503, and
creating or waking a trial computer answers 503 `trials_off`. Trial computers already awake keep running until their
minutes or their idle time run out, then sleep. A trial can still be read, put to sleep and ended. The owner's
computers are not affected.

Cost: each day at most `TRIALS_PER_DAY` trials start, each with `TRIAL_MINUTES`. With the defaults that is 10 awake
hours of `standard` a day on average. That is about 57 cents (CPU idle) to $1.30 (CPU flat out) a day, so at most about
$40 a month, plus snapshot storage, which has no published price. Several days' trials can spend their minutes on the
same day, and a computer whose snapshot keeps failing can run 10 minutes over.

### In the app

Settings shows the trial under Computer, Cloud computers. later.dog asks `GET /v1/trials` only while no cloud computers
are set up: no `computers.json`, no `LATERDOG_COMPUTERS_API` and no Boat key. It asks the service in
`DEFAULT_TRIAL_API` (`server/laterdog/cloud-trial.ts`), which is `https://cloud.later.dog/v1` since 0.3.6: this Worker's
custom domain on later.dog's own deployment. `LATERDOG_TRIAL_API` overrides it, for testing, and `off` switches the
trial off. Tests and isolated fixtures run with it off.

- **Start free trial** writes the key to `~/.laterdog/computers-trial-key` and the trial's state to
  `~/.laterdog/computers-trial.json`, both mode 600, and opens the page. While Settings is open, it checks every 3
  seconds until the trial starts, then every 30 seconds. A trial started with Settings closed is picked up the next
  time Settings opens.
- Once `GET /v1/trial` answers, the trial is this installation's cloud computers until it ends. `computers.json` and
  `LATERDOG_COMPUTERS_API` come first whenever they are set.
- **End trial** asks first, then calls `DELETE /v1/trial`. A 401 means the trial has already ended. Either way it is
  marked ended and the key file is deleted. The app offers no second trial. Deleting both files offers it again, but
  the network limit still applies.
- A trial computer that answers `trial_used_up`, `trial_ended` or `trials_off` stops waking at once.
- later.dog handles trial requests one at a time, so a check still waiting for the service finishes before a Cancel or
  **End trial** runs.

## Costs

Containers bill only while running, per 10 ms, on Workers Paid. Cloudflare's rates (pricing page updated 2026-10-05):

- Memory: $0.0000025 per GiB-second of the instance's size, while running.
- Disk: $0.00000007 per GB-second of the instance's size, while running.
- CPU: $0.000020 per vCPU-second, only for CPU actually used.
- Asleep: no container charges. Snapshot storage has no published price, so it is not included here.
- Workers Paid includes 25 GiB-hours of memory, 375 vCPU-minutes and 200 GB-hours of disk a month.

| Size | Awake, CPU idle | Awake, CPU flat out |
| --- | --- | --- |
| small (`standard-1`: ½ vCPU, 4 GiB, 8 GB) | about $0.038 per hour | about $0.074 per hour |
| standard (`standard-2`: 1 vCPU, 6 GiB, 12 GB) | about $0.057 per hour | about $0.13 per hour |
| large (`standard-3`: 2 vCPU, 8 GiB, 16 GB) | about $0.076 per hour | about $0.22 per hour |
| xlarge (`standard-4`: 4 vCPU, 12 GiB, 20 GB) | about $0.113 per hour | about $0.40 per hour |

An idle XFCE desktop uses little CPU. So a standard computer costs about 6 cents per awake hour and nothing while asleep.
The 8-hour backstop caps a forgotten computer at about 45 cents. Worker requests and Durable Object time are billed
separately and are small next to the container.

## Deploy to your own Cloudflare account

You need a Workers Paid account with Containers, a domain on that account, `wrangler login`, a running Docker engine,
Node 24 and pnpm. The image is built locally for linux/amd64. On Apple silicon that build is emulated and takes several
minutes the first time.

`wrangler.jsonc` pins `images.desktop` to the image later.dog's deployment runs, by digest in the account's registry,
so a deploy never rebuilds or drops it. For your own account, or to ship a change under `container/`, set it back to
`{ "dockerfile": "./container/Dockerfile", "build_context": "./container" }`.

```sh
cd deploy/laterdog/computers
pnpm run setup
```

`pnpm run setup` runs `scripts/deploy.sh`. It:

1. installs this package on its own (`--ignore-workspace`);
2. runs `wrangler deploy` through `scripts/live-deploy.mjs` (it refuses while anyone is using their home or computers,
   [live-deploys.md](../../../docs/laterdog/live-deploys.md)), which builds and pushes the image and deploys the Worker;
3. creates the API key once, in `~/.laterdog/computers-key` (mode 600), and sets the secret `COMPUTERS_KEY_SHA256` to its
   SHA-256 (the key never leaves the machine);
4. sets `DESKTOP_SIGNING_KEY` to a random value if the Worker has none;
5. waits until the Worker accepts the key at `LATERDOG_COMPUTERS_URL` (default `https://cloud.later.dog`), then writes
   `~/.laterdog/computers.json` (mode 600).

Secrets go to wrangler on stdin and are never printed. Run it again to redeploy; it keeps the key. On 2026-10-08 it took
2 minutes 29 seconds with Docker's build cache warm.

For Worker-only changes, `pnpm run deploy:worker` (`--containers-rollout=none`) redeploys without building the image.
It keeps the image the last deploy prepared. It took 7 seconds. To ship a new image digest from `wrangler.jsonc`, run
`node scripts/live-deploy.mjs computers` from the repository root, without `none`. It uploads the new image map, and
restarts no running computer: each starts the new image when its own object starts it again. Pool hosts are replaced
by hosts on the new image, then drained (warm engine pool, above). An active object keeps its old code for up to 5
minutes after any deploy, so calls between objects use only methods and fields the deployed code already has
([live deploys](../../../docs/laterdog/live-deploys.md#objects-take-new-code-within-five-minutes)).

### Turning on free trials

Trials stay off until all of this is done. Nothing here prints a secret.

1. In the Cloudflare dashboard, open **Turnstile** and choose **Add widget**. Use the hostname
   your Worker's domain and the mode **Managed**. Put its site key, which is public, in
   `TURNSTILE_SITE_KEY` in `wrangler.jsonc`.
2. Set the two secrets. Paste the widget's secret key when wrangler asks for it:

   ```sh
   pnpm exec wrangler secret put TURNSTILE_SECRET_KEY
   openssl rand -base64 48 | tr -d '\n' | pnpm exec wrangler secret put TRIAL_NETWORK_KEY
   ```

   Changing `TRIAL_NETWORK_KEY` later forgets which networks have had a trial.
3. To limit countries, set `TRIAL_COUNTRIES` to two-letter codes, such as `"US,CA"`. A request whose country is not
   known is then refused.
4. Set `TRIALS_ENABLED` to `"true"` and run `pnpm run deploy:worker`.
5. `curl -s https://<your domain>/v1/trials` should answer `{"offered":true,...}`.
6. To offer trials from your own fork of the app, set `DEFAULT_TRIAL_API` in `server/laterdog/cloud-trial.ts` to your
   service, `https://<your domain>/v1`, change the test that names it, and release. To try it first, start later.dog
   with `LATERDOG_TRIAL_API` set to that address.

`wrangler.jsonc` is later.dog's own deployment: it serves `cloud.later.dog` as a custom domain only,
with trials on and later.dog's public Turnstile site key. For your own deployment, point `routes` at a domain
on your account (or remove it) and set your own site key.

`TrialRegistry` is declared in `exports` like the other classes. Wrangler 4.149 treats `exports` as the Durable Object
declaration and refuses `migrations` alongside it, so no migration is written. That was read in wrangler's code, not
seen in a deploy.

Cloudflare limits image storage to 50 GB per account. List images with `wrangler containers images list` and remove old
ones with `wrangler containers images delete <image:tag>`.

## Checks

- `pnpm test`: unit tests for the pure logic. API key check, desktop link signing, ids, routing, input validation,
  output capture, the idle policy and the free-trial rules. `test/exec-env.test.ts` covers exec's `env` (the rules,
  the merge, and that values stay out of the record, the logs and error bodies) and the `xlarge` size;
  `test/entrypoint.test.ts` covers the `ComputersApi` entrypoint and that the public route still needs the key.
  `test/quit-browser.test.ts` covers Chromium quitting before the snapshot, and `test/chromium-policy.test.ts` the cache
  cap and the session restore in the managed policy. `test/ready.test.ts` and `test/wake-readiness.test.ts` cover the screen answering, the desktop being drawn (and the two
  grace periods), screenshots waiting for it, and a desktop link while starting; `test/novnc.test.ts` checks the vendored
  noVNC against the import graph.
  `test/trial-flow.test.ts`, `test/trial-registry.test.ts` and those two also run the Worker's own request handling and Durable Object classes against in-memory stand-ins (`test/fakes.ts`:
  SQLite from `node:sqlite`, a fake container and a clock that fires alarms). The stand-ins are not Cloudflare, so
  passing them says nothing about the live platform.
- `pnpm run eval:haiku`: the Claude Haiku against Kimi parity eval (`test/haiku-parity.ts`), live and never part of
  `pnpm test`. Six recorded later.dog turns with the real computer tools: a plain answer, picking `computer_list`,
  filling `computer_exec`'s arguments, waking a sleeping computer after a list, clicking the green button on a
  generated screenshot, and answering in words after a tool result. The two turns with tool history carry Kimi-style
  tool-call ids (`functions.computer_list:0`). Each runs `HAIKU_PARITY_RUNS` times (3) per model;
  it prints a table, writes JSON to `HAIKU_PARITY_REPORT` when set, and fails when Claude passes fewer runs than Kimi on
  any turn. It also fails, as "eval invalid" rather than a parity result, when either model gave no answer on any run,
  either passed none of its runs, or Kimi passed fewer than half of its runs. The turns are hand-built, use a short
  stand-in system prompt rather than the dog's full one, and use the non-streamed path only. It needs `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (Workers AI and AI Gateway run access) and
  `AI_GATEWAY_ID` (`laterdog`) with the Anthropic key stored on that gateway. Kimi is called on the Workers AI
  REST API, Claude on the gateway's Anthropic endpoint, both with the same request translation the Worker uses.
  `test/haiku-parity.test.ts` checks the eval itself against a fake upstream.
- `pnpm run check`: `wrangler types` and `tsc --noEmit`.
- `pnpm exec oxlint --deny-warnings deploy/laterdog/computers`, from the repository root.
- `pnpm run dry-run`: `wrangler deploy --dry-run` through `scripts/live-deploy.mjs`. This builds the image too.
- Local image smoke test (native arch): `docker build -t laterdog-computer:dev container && docker run --rm -p 6080:6080 laterdog-computer:dev`,
  then open http://localhost:6080/vnc.html. Chromium runs with `--no-sandbox` there when the Docker engine refuses
  user namespaces (`container/chromium-flags` adds the flag only then); the managed policy hides its warning bar.
- `pnpm run smoke`: `scripts/smoke.mjs` against the deployed Worker, 34 checks. Auth; create and boot; exec as `dog` on
  `:0`; files; Chromium; screenshot; the viewer page and noVNC through the signed path; the raw WebSocket upgrade (HTTP
  101, then the `RFB 003.008` greeting as a binary frame, then a round trip to the VNC server); a forged link; exec
  timeout; sleep; wake; the file survives; the old link dies; the desktop is drawn again; delete. It reads the key from
  `~/.laterdog/computers-key` and never prints it. Screenshots go to `--out <dir>`.

## Verified live, and not

Seen working on 2026-10-08:

- everything `pnpm run smoke` checks;
- the idle sleep and the open-viewer rule, with a 1-minute idle time;
- in a real browser: the viewer showing the live desktop; **Take over** (a click opened a terminal, and typed keys
  created a file the API then found); **Hand back** (clicks stopped reaching the desktop);
- deleting a computer with a viewer open: the viewer is closed (code 4002) and told the link ended. Status and `GET`
  requests during the delete get 200 or 404, never an error.

Not seen live yet: the 8-hour `MAX_AWAKE_HOURS` backstop, the platform's inactivity-timeout backstop, the 30-day snapshot
expiry, recovery after Cloudflare restarts a host, the `small`, `large` and `xlarge` sizes, renaming
(`PATCH`), and the list endpoint with computers in it.

Also not seen live yet, added after the last deploy and only unit tested against the stand-ins:

- `env` on exec. Not verified: that Cloudflare's `exec()` sets the values on the process the way it sets `DOG_ENV`, that
  a child detached with `setsid -f` inherits them (it does in plain Linux, and nothing in the command path clears the
  environment: `timeout` and `bash -lc` keep it, and Debian's default login files, which the Dockerfile does not
  replace, only set `PATH` and the like; the files in a built image were not inspected), and that Cloudflare's
  own logs (Workers Logs, container observability, the runtime) never record exec options.
- The `xlarge` size (`standard-4`). Whether this account's Containers limits allow it was not checked.
- The `ComputersApi` entrypoint and a service binding to it.
- Cmd+V and Cmd+C in the viewer. `scripts/testing/desktop-screen-paste-ui.e2e.test.ts` runs this page and noVNC in
  headless Chrome against a fake VNC server, with a stand-in for the Mac's clipboard. Not seen: x11vnc on a computer
  taking the typed keys and the clipboard, and the later.dog app's screen window reading the Mac's real clipboard.

Claude Haiku first has not run live: no Anthropic key is stored on the gateway yet and `ANTHROPIC_FIRST` is `0`. Only
the fake-upstream tests cover it. Not verified: that the binding's universal `run()` picks up the gateway's stored
Anthropic key and honours `cf-aig-no-wholesale`, the exact tool-call id format Kimi K2.6 on Workers AI writes, the real Messages stream against the translation, cache hits on real traffic, and whether Haiku matches
Kimi on tool and computer turns (`pnpm run eval:haiku` has not been run).

Free trials have not been deployed or seen live. Not verified: the Turnstile widget and siteverify with real keys
(Cloudflare's test keys cannot pass the hostname, action and claim checks), `cf-connecting-ip` and the country on real
requests, the new `TrialRegistry` class deploying without a migration, `TrialRegistry` waiting on a computer that
charges the trial back while it waits, and what the snapshots of trial computers cost.

## Limitations

- It runs on public-beta Cloudflare APIs: the `durable_object` scheduling policy, `ctx.container.exec` and snapshots.
  They may change.
- A snapshot holds the disk, not memory. After a wake the desktop starts fresh. Apps that were open are closed. Files
  are kept.
- A snapshot is tied to the image it was taken from. A new image only affects computers created afterwards. Existing
  computers keep restoring their own snapshots. There is no way to move a computer to a new image.
- A snapshot expires 30 days after it was taken or last restored. A computer asleep longer than that cannot be restored.
- A snapshot can be at most 20 GB.
- The Worker API cannot list or delete snapshots. Deleting a computer forgets its snapshot, which expires on its own.
- If the platform stops a container without our snapshot (a host restart, the inactivity backstop), changes since the
  last sleep are lost. The computer shows `error` until woken.
- No Docker inside a computer: containers are not privileged.
- On a dog's own computer and a task machine the `dog` user is not a security boundary: it has sudo, and the boundary
  is the VM each computer runs in, which holds one dog's (or one thread's) work only. The pool and the personal box,
  which hold many dogs, separate them by user instead (see the pool agent and the personal box).
- On the personal box a dog has no root: `sudo` runs the command as the dog itself. Packages a dog installs with apt
  go into its own home and run without their install scripts; a package that needs a root service does not work there.
- Chromium keeps its own sandbox on Cloudflare (user namespaces work there). Where they are refused, it runs without it
  (`container/chromium-flags`).
- A desktop link gives full control until it expires or the computer sleeps. An open viewer keeps the computer awake,
  up to `MAX_AWAKE_HOURS`.
- Some boots are slower: 15 to 18 s instead of about 6 s, in two of eight boots. The likely cause is a host fetching
  the image; that is not confirmed. The image is 526 MB compressed (539 MB before the desktop change; arm64, as built
  locally; the amd64 image Cloudflare runs was not built), and its pull is not something the startup script can change.
- The timings in Waking and readiness are from a local Docker VM, not Cloudflare. How long the platform takes to place
  and pull is outside them. Not seen live: the 250 ms poll, `desktopAvailable`, the held WebSocket upgrade, the static
  assets and their cache headers, and the new image's dock.
- Free trials are limited per network, not per person. Everyone behind one IPv4 address (an office, a campus, a
  carrier-grade NAT) shares one trial per window. Someone with many networks (VPNs, proxies, IPv6 ranges) can start
  more; Turnstile and `TRIALS_PER_DAY` bound that. Whoever takes a day's trials leaves none for others that day.
- A trial computer has the same internet access as any other, so someone could misuse its minutes (spam, scanning).
  Nothing inspects the traffic.
- Any Worker on the account with a service binding to `ComputersApi` has the owner's full access, without a key.
- An ended trial frees its key: the same key can start a new trial from another network, as a new key could.
- The trial page is in English only.
- The screen is fixed at 1280×800. No audio. No file transfer in the viewer: use the API.
- In the viewer, Cmd+V types the clipboard's text into the field that has focus on the computer (line breaks as
  Shift+Return, so a terminal runs each line); text over 2000 keys goes on the computer's clipboard and is pasted with
  Ctrl+V 300 ms later. A held Cmd+V pastes once, and nothing is pasted while the screen is not connected. Cmd+C copies
  the text the computer last selected or copied while the viewer had focus. Clipboard text may be Latin-1 only in both
  directions: noVNC falls back to it unless the VNC server takes UTF-8 (not checked), and other characters then become
  `?`. Both need the browser's clipboard permission, which the later.dog app grants its screen window. Other Cmd
  shortcuts reach the computer as noVNC sends them on a Mac, left Cmd as Alt and right Cmd as Super, except that after a
  paste they are dropped until Cmd is let go. Typed text outside Latin-1 depends on the computer's keyboard map.
- Files move 16 MB at a time. Command output keeps 1 MiB per stream.
- Commands get the environment in `src/computer.ts` (`DOG_ENV`) plus `PATH`, not the image's other variables, plus the
  request's own `env` for that command.
- When a viewer's connection to the desktop ends, the runtime sometimes logs an uncaught `Network connection lost` on
  the Durable Object (twice in the viewer sessions we logged). Nothing failed with it: the request still succeeded, and
  the computer still went to sleep normally. The cause is not known.
