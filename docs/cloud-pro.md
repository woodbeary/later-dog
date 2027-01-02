# later.dog Cloud: the home machine

later.dog Cloud gives one person an always-on later.dog server of their own:
their Cloud home. It holds the account's one workspace (dogs, chats, routines,
memory), and the Mac app, the iPhone app and the web are screens onto it.
Every account that signs in gets one. Using the Mac app without an account
stays free.

`cloud.later.dog` knows three tiers (`Tier` in
`deploy/laterdog/computers/src/gateway.ts`):

- **trial**: no account. No AI from later.dog beyond small checks, and one
  short cloud-computer trial.
- **home**: a signed-in account's Cloud home. The full computer allowance: every dog
  gets its own computer (`PLAN_HOURS` of computer time, granted for 90 days at
  a time). No AI beyond small checks: dogs use the person's own.
- **plan**: the $10-a-month later.dog Cloud plan through Square
  (`PLAN_PRICE_CENTS`). A computer allowance that resets each billing month, plus included AI and voice:
  the app offers it when a trial runs low or ends. Whether the website shows
  the price is an open launch decision.

Only plan and owner keys get speech from later.dog. ElevenLabs voice is for them:
when `ELEVENLABS_MODE` is `byok` or `secret` and `ELEVENLABS_CHARS_PER_DAY` is
above 0, each plan key gets `ELEVENLABS_PLAN_CHARS_PER_DAY` (1,000 by default)
ElevenLabs characters a day, then Aura-2. Trial and home keys never reach
ElevenLabs. The defaults (`off`, `0`) keep plan and owner keys on Aura-2. See
`deploy/laterdog/computers/README.md` for the budget.

## Today, on Cloudflare

The home runs on Cloudflare, not Fly. The pieces:

- **accounts.later.dog** (`cloudflare/control-plane/`): email-code sign-in,
  accounts, and the device token each Mac and iPhone holds.
- **The home Worker** (`deploy/laterdog/home/`), routed at
  `<id>-home.later.dog`: a Worker, a Durable Object per home and a Container
  running this repository's `cloud-home` image. The Worker starts a sleeping
  home only for a request it can check (see Security summary), and the home
  sleeps 30 minutes after its person's last request. Its state is saved to
  R2 and restored when it wakes.
- **cloud.later.dog** (`deploy/laterdog/computers/`): each dog's own cloud
  computer, the plan's included AI (DeepSeek V4.1 Flash and Grok, through AI
  Gateway) and voice (Aura-2, or ElevenLabs when it is switched on), and the
  plan itself. The home holds an included key for these, so every dog on
  a home gets its own computer. For AI, a free account's home needs the
  person's own sign-in to Claude, ChatGPT, Grok or Cursor, or their API key.

The rest of this page is contract version 1, written when the home was a Fly
machine. The boot variables, the loopback rule, pairing, lending the Mac and
the security rules still describe the server in the `cloud-home` image. Read
these parts as history: the Fly app, volume and `fly.dev` origin (the home is
a Container with R2 state at `<id>-home.later.dog`), "includes no AI usage"
(the plan now has the included AI above), the Personal, Pro and Max plans
(there is one plan), and the published image (the image is built by
`.github/workflows/cloud-home-image.yml`, run by hand, and pushed to
Cloudflare's registry).

This page is the later.dog half of a contract with three parties:

- **the home machine**: this repository's `cloud-home` image (`Dockerfile`, `deploy/cloud-home/`);
- **the Admin** (laterdog-cloud, `docs/consumer-cloud.md` there): provisions
  the app, holds the machine's signing secret, and answers the desktop's Cloud
  session;
- **the desktop app**: signs in to Cloud, lists the machine under Servers,
  and offers **Open My Cloud**.

Contract version: `1` (`cloudContractVersion` on the wire).

## What the person sees

1. They subscribe on the Cloud site. The Admin creates the Fly app and machine.
2. They open the desktop app, go to **Settings → later.dog Cloud** and sign in (the
   existing device sign-in). A **Your Cloud** card says **Setting up** until
   the machine is up.
3. When it is ready, the machine appears under **Servers** as **My Cloud**, and
   the card offers **Open My Cloud**. One click opens the machine in the
   app window, signed in. There is no second confirmation.
4. The first thing the Cloud shows is its engine sign-in
   (`src/components/CloudEngineSignIn.tsx`). It is the same list the desktop
   shows when no AI can run (`src/components/NoEngines.tsx`), from one place
   (`src/components/AiChoices.tsx`): the included AI on a paid plan, then Claude, ChatGPT, Grok
   and Cursor. Each **Sign in** opens the same sign-in sheet as Settings →
   AI accounts → Add account; an engine this Cloud computer cannot run says
   **Not available here**. API keys stay in Settings.

   It says plainly that the person's AI plan limits apply to bots that work
   around the clock, and that Anthropic's Claude Max plan or an API key works
   best for heavy use.
5. Until one of those engines can run, every bot on the Cloud, including the
   default one, shows this sign-in rather than a chat that fails its first
   turn. Once one can run, the chat takes its place. Sign-ins stay on the
   machine's volume (`~/.claude`, `~/.codex`, `~/.grok`, Cursor's own folder,
   the server's own config).

   Settings › AI accounts on a Cloud home uses the same sign-ins: the
   **ChatGPT** tile signs in with Codex's device code (`codex login
   --device-auth`, in the account's own folder under the data folder), never
   the desktop's browser sign-in, which OpenAI only allows on the computer
   running later.dog. **Grok** signs in with xAI's code and signs out with
   `grok logout`, then removes `~/.grok/auth.json` if it is still there.
   **Cursor** runs `cursor-agent login` with `NO_OPEN_BROWSER=1`, shows the
   link it prints, and signs out with `cursor-agent logout`. On an older image without the Grok CLI, Grok's setup card says
   so in one line and offers an xAI key instead.

The Cloud's `GET /api/auth/session` answers `"cloudHome": true` for a paired
session; that is how the web UI knows to open the engine sign-in instead of
the welcome flow, which describes the person's own computer (it can still be
replayed from Settings).

### Use My Cloud on your phone

1. Get the phone app: the menu under your name → **Get the phone app** (App
   Store for iPhone, APK for Android).
2. The same menu → **Connect your phone · to your Cloud (always on)**, or
   **Settings → later.dog Cloud → Use My Cloud on your phone**. The Cloud opens in
   the app window at its phone pairing.
3. **Create pairing code**, and scan the QR code with the phone app.

How it fits together (`src/lib/phone-pairing.ts`):

- **Connect your phone** opens Settings → Remote access at the pairing that
  fits the window, with focus on the button that shows the code: this
  computer's phone flow in the desktop app on its own computer, the Cloud's
  own pairing code (`ServerPairingCard`) on a Cloud home, and any other
  server's pairing code only for a session that may make one (the owner on
  that machine or an admin session, where pairing codes are on).
- On this computer, when the verified snapshot shows a paid plan (any tier)
  and a Ready Cloud, the menu has two **Connect your phone** lines: *to your
  Cloud (always on)* first, which does what **Use My Cloud on your phone**
  does, then *to this computer*. A paid plan whose Cloud is not Ready keeps
  the single *to this computer* line, with a note that the Cloud will show
  there. A failed switch opens Settings → later.dog Cloud.
- **Use My Cloud on your phone** shows for a paid plan. With a Ready Cloud it
  calls `cloud-account:connectHomeForPhone`, which takes no arguments and
  connects as **Open My Cloud** does, adding the one fixed request
  `?desktop-settings=phone` (on `/pair` too, which carries it on once paired).
  The Cloud's page opens Settings on its phone pairing. It never makes a code
  by itself. Before the Cloud is Ready, or if opening it failed, the card
  lists the two steps instead. On the Cloud itself, Settings → later.dog Cloud
  offers the same button and opens the pairing directly.

### Only your own devices

A Cloud home is personal (`server/cloud-owner.ts`): only the owner's own
devices connect (the desktop app, a phone, a browser signed in from the Cloud
page), each with an admin session that the Admin's signed pairing, or one of
those devices, gave it. The server mints and accepts nothing else, and says
so in one line, "later.dog Cloud is personal: only your own devices can connect.":

- `POST /api/auth/pairing` refuses a window without admin scope (Remote
  access offers no chat-only choice there), and `POST /api/auth/pair` and
  `POST /api/pair` never redeem one;
- email sign-in (`/api/auth/email/start`, `/api/auth/email/verify`) is off,
  and Settings' People section, with its invites, is gone (a `signIn` list in
  `PUT /api/config` is refused);
- a session without admin scope does not authenticate (nor its event-stream
  tickets), and the paired devices list shows only the owner's.

At every start, any stored session without admin scope is revoked (the log
says how many), and what it opened or wrote is nobody's. Its key is written
to `cloud-owner.json` before anything else happens, so no crash or failed
save can ever make it the owner's.

Before, every device carried its own key (v0.1.91), so a device the owner
unpaired made the owner's own conversations read as someone else's. Once, at
the first start of a personal Cloud home, and again after a restore, the
keys named until then are settled, in two tiers:

- **Adopted:** every key that opened a conversation, wrote a line or
  answered a card, except a revoked one. Its conversations and rooms are the
  owner's for who opened them, their approval level (Auto or Full stay) and
  their folder. A device that only ever wrote a line counts too.
- **Proven:** only a key with proof it was the owner's: a device of theirs
  still paired at that start, or one that answered a card (on a Cloud home
  only the owner's devices can). Only proven keys' words reach the lent Mac,
  memory capture, recall and the recent-work brief.

This is honest about what cannot be known. A guest the owner unpaired before
the upgrade (or whose session expired) cannot be told apart from an owner's
old device, so their conversations are adopted: they run at the bot's level,
in its folder. Their lines never reach lending or memory, though, and any
conversation holding one is kept out of both. A guest still paired at the
upgrade is revoked and stays nobody's.

Routines fail closed. A routine is the owner's only with proof: the owner's
key as its writer, the owner's fingerprint on it (a routine they wrote
from their own device), or a restore the owner started (Copy this computer
here, or a backup restored in Settings); a routine made from the owner's bot template,
or a proposal the owner approved, is recorded as theirs when it is made.
Every other routine is nobody's: it runs confined, like a guest's, and
reports into a conversation that is nobody's. An owner's routine reports
into a conversation that is the owner's: the bot's main thread, unless
someone else opened that one.

A webhook is the owner's: only their own devices can create, edit or rotate
one, so its runs work at the bot's own level, in its project folder, with its
shell, as on the desktop. What a webhook brings in still never reaches the
lent Mac, whether it starts a run or posts to chat (below).

The routines a revoked session wrote are paused at that start, and the
conversations it opened lose their working folder: their next turn works in
a folder of their own, never the owner's project.

A routine that ends up nobody's though it is the owner's (for example one a
v0.1.91 bot template made on the server, which recorded no writer) runs
confined, and a run that cannot says so: open it and save it once, and it is
the owner's again, with full access. A routine the owner approved on a bot's
proposal card is theirs (the card records who allowed it, and what it
showed: a routine from before counts only while it still runs exactly that,
the same instructions, bot, schedule and place, with no attachment), and so
is one created at once in the owner's own Full-access conversation, or by a
run of one of the owner's routines. Approving a change (an edit, a pause, a
resume) keeps a routine the owner's only if it already was: it never makes
anyone else's routine theirs. One a bot creates or changes at once from any
other conversation is nobody's, like anyone else's edit. Resuming, moving or
retiming a routine keeps it the owner's when they are its writer and no
fingerprint of theirs is on it yet (a template, a restore); a fingerprint
that no longer matches what it runs is renewed only by the owner rewriting
its instructions. Each run of a routine works in a conversation opened like
its results conversation, so a nobody's routine's run is confined to a
folder of its own.

A key that is adopted but not proven still costs something: its lines keep
that conversation out of lending and memory. Starting new conversations
avoids it.

At the first personal start the log also says to review **Settings → Remote
access → Paired devices**, which now shows only admin devices, and to sign
out any that isn't the owner's: a device paired with full access before is
the owner's from then on, and nothing can tell otherwise.

`cloud-owner.json` is this machine's alone: it is never in a backup, and a
restore leaves it in place and settles what it brought (it records the last
restore it settled, so one applied at a start that ended early is settled at
the next). A restore is proof only for routines that report into a
conversation that names nobody yet or the owner: a backup from before can
hold a guest's routine, which stays nobody's. The guest rules below stay,
fail-closed, for what a guest left behind.

The card shows one of: **Setting up**, **Ready**, **Stopped**, **Payment
problem**, **Could not be set up yet**. Only Ready can be connected to.
Signed out of Cloud, the app makes no Cloud request and nothing on this page
runs.

### No setup checklist

A Cloud home has no setup card or checklist. Signing in is the setup: the
engine sign-in above shows until an AI can run, the Mac's dogs come over by
themselves (docs/copy-workspace.md), and the first dog says hello. The server
still records `onboarding.firstTurnAt` once, on a Cloud home only, for a turn
that finished in a bot's conversation or a room.

While a window shows a Cloud home, the sidebar's server switcher reads **My
Cloud · always on**; in a browser, a plain label says the same.

### Where bots work

A Cloud home is a headless Linux server, so its bots have two places: the
built-in browser and cloud computers. It never offers **This computer** (that
would be the server itself) or a **Local VM** (a Fly machine has no container
runtime). The person's own Mac is reached only when they lend it (**Let My
Cloud use this Mac**, below), through the shared-computer tools.

- Neither place is listed in the Computer panel, the composer's place chip, a
  bot's Works on setting or Settings → Computers (the config answers
  `"cloudHome": true`), nor in `select_computer`, which also drops `vm_exec`.
  Auto never lands on either.
- A bot still set to either (an older or imported setting) has each task
  refused with a sentence saying so, suggesting Auto, Cloud or Browser and,
  for This computer, lending the Mac.
- Every turn's system prompt says the bot runs in the cloud. Asked about the
  person's own computer, a bot with the shared-computer tools checks for a lent
  Mac and, finding none, says so and how to lend one; a bot without them says
  it cannot reach it. Either offers the browser and cloud computers, never a
  place that cannot exist.
- The built-in browser is on unless the person switches it off in Settings.
  The desktop turns it on in its first-run welcome, which a Cloud home skips.

`shared/cloud-home.ts` decides which places are offered, for the server and
the app alike.

### Live calls

A Cloud is personal, so in the desktop app its own page may use the
microphone for a Live call, as this computer's own page does. That is the
microphone only, never the camera or screen capture, and only for the main
frame of the app's window at the exact origin of the person's Cloud
(`electron/app-permissions.mjs`, `appPermissionHandlers`). One rule says which
Cloud that is, for the microphone and the Cloud page's Settings → Plan alike
(`electron/cloud-home.mjs`, `myCloudOrigin`): the machine the Cloud sign-in
verified or, failing that, the one this same account last verified in this
app session. That last one counts while a check is pending or has failed, and
also after the sign-in has ended or expired, when Settings → Plan on the Cloud
says "sign in again on your computer". A check that names no machine for the
account ends it (a stopped machine named without its address does not). A
call placed while a saved sign-in is still restoring, in the first seconds
after launch, waits for it (at most 5 seconds) rather than being refused.
Signing out of later.dog Cloud takes it away at once, and so do another
account, companion client mode and restarting the app before a check succeeds
(the last verified Cloud is kept in memory only); every other server's page
stays refused. In a web browser, the browser asks for the microphone for
the Cloud's address.

- **The key is the person's own.** No Cloud plan includes Live calls: the
  person pastes an OpenAI API key from a project with GPT-Live access. It is
  saved on the Cloud (`PUT /api/config`, as a server page has no credential
  store), and the Live copy says so.
- **The voice knows where it runs.** In the bot's own words
  (`CLOUD_HOME_PLACE` in `server/system-prompt.ts`), it is told it runs on
  the person's My Cloud, not on their own computer, and that the bot changes
  things on My Cloud (`liveInstructions` in `server/live-call.ts`).
- **A busy line names the app, never "this computer".** A Cloud is reachable
  from any machine, so a call is named by the app that holds it: a web
  browser (`client: "web"`) or the desktop app (`"desktop"`, on This
  computer or My Cloud). A second call is told "Another Live call is running
  in a web browser. Hang up there first." or "…in the desktop app…", and a
  browser's call shows in other windows' call bars as "Ada is on a Live call
  from a web browser". The phone apps show a client they don't know as
  "another device".
- **One voice button, with the included voice.** A one-to-one chat always
  shows one voice button. It takes turns with the included voice and the Mac
  app's on-device speech recognition, which the Mac app also lends to the
  person's own Cloud page (`electron/speech-sender.mjs`, `remoteSpeech` in
  `electron/capabilities.cjs`, kept on every capabilities change by
  `electron/page-capabilities.mjs`). Dictation stops when that page navigates
  away. Only when taking turns can't work in that
  window and a Live key is already saved does it make a Live call. Otherwise
  it says "Voice call unavailable" with one plain reason; it never asks for a
  key (`callRoute` in `src/lib/call-route.ts`). A room has no call.

### Open in the app: `laterdog://cloud`

The Cloud page (`https://cloud.later.dog/cloud`) can offer **Open in the
app** as a link to exactly `laterdog://cloud`. The app accepts that string
and nothing else: no path, query, fragment or trailing slash, and it ignores
any other form. Like `laterdog://organization`, it is an action, not a
router. It never carries an address, a pairing code or a credential; the app
decides everything from its own verified state (`electron/cloud-entry.mjs`).

1. The link starts the app, or brings it forward if it is already running
   (launch argument, a second instance, or macOS `open-url`, including one
   that arrives before the app is ready). If the window already shows
   **My Cloud**, coming forward is all it does.
2. Otherwise the window returns to this computer (a hosted server that was
   showing stays saved under **Servers**) and opens **Settings → later.dog Cloud**.
   Before that view acts, the app gives a saved Cloud sign-in up to five
   seconds to finish restoring, so it is never mistaken for signed out.
3. Opened this way, the view acts on its own, with no confirmation:
   - signed out: it starts the existing device sign-in at once, which opens
     the browser approval page with the code filled in
     (`/cloud/desktop?code=…`);
   - signed in and the Cloud is **Ready**: it connects to **My Cloud**,
     exactly like **Open My Cloud**;
   - after that sign-in completes, or when the Cloud becomes **Ready** while
     the view is still open, it connects then;
   - anything else: the card shows the status and the person decides.

It starts at most one sign-in (only when signed out on arrival; a later
sign-out in that view starts nothing) and one automatic connection per link.
A failed connection shows the card's error; clicking the link again retries.
Closing Settings or choosing another section ends it. While it is open, the
first-run welcome waits, as it does for Organization settings. A normal visit
to **Settings → later.dog Cloud** never signs in or connects by itself.

The link does nothing in development builds, and in companion client mode it
explains that the app must be disconnected from the other computer first.
The `laterdog` scheme belongs to the installed app: on macOS through the
app bundle, on Linux through the `.deb`'s desktop entry, and on Windows (and
for an AppImage) once the installed app has started at least once, since it
registers itself at startup. Before that, or if the app is not installed, the
browser has nothing to open (it shows nothing or an error), so the Cloud page
should keep a download link next to the button.

### Use in your browser: `/pair#signin=…`

For people without the desktop app, or on another computer, a Chromebook or an
iPad, the Cloud page's **Use in your browser** opens the Cloud's own web UI in
a new tab, signed in after one **Continue**, with nothing to copy.

1. The Cloud page opens a blank tab from the click itself (so no pop-up blocker
   stops it) and cuts it off from the page (`opener` set to null).
2. The Admin sends the machine a signed pairing request with
   `"purpose":"browser"` and `"owner":"<the account's email>"` (below). The
   machine opens a **browser sign-in** window: single use, admin and client
   scopes, at most two minutes, redeemable only by its 256-bit credential
   through a browser sign-in, and recording its owner. The answer has no
   typeable code and says `"purpose":"browser"` back.
3. The tab goes to `https://<app>.fly.dev/pair#signin=laterdog_pair_…`. The
   credential is only in the fragment, which never reaches a server, a proxy
   log or a `Referer`.
4. Before anything renders, the web UI takes the fragment off the address bar
   and replaces the tab's history entry (`takeBrowserSignInFromLocation`,
   `src/lib/session.ts`). It asks the machine whose Cloud this is
   (`POST /api/auth/pair` with `{code, browser: true, preview: true}`, which
   redeems nothing and counts toward no lockout) and shows **Signing in to
   <owner>'s Cloud** with one **Continue** and a quiet *Not your email? Close
   this tab.* (`src/pair/BrowserSignInPage.tsx`). Nothing is redeemed until the
   person continues, so a link someone else sent never signs a browser in to
   their Cloud unseen.
5. **Continue** posts `{code, label, cookie: true, browser: true, attemptId}`
   to `POST /api/auth/pair`, always, whether or not this browser is already
   connected. The server redeems it into a session and sets this browser's
   `HttpOnly`, `SameSite=Lax`, `Secure` session cookie, replacing (and
   revoking) any session this browser already had here. The tab then goes to
   `/`. A retry after a lost answer reuses the page's attempt id and gets the
   same session. `browser` without `cookie: true` is a `400`.
6. A spent, expired or unknown sign-in shows the pair page with *This sign-in
   link has expired or was already used* and never shows the credential.

**Scope:** the session has admin and client scopes, the same as the desktop
app gets from its own Cloud pairing: the owner, who can sign engines in and
manage the Cloud. It is labelled with the browser (for example "Safari on
iPad") in the Cloud's paired devices, where it can be revoked; a session whose
answer never arrived is listed and revocable the same way. The sidebar's
**My Cloud · always on** adds *<owner>'s Cloud* under it (`GET
/api/auth/session` answers `owner`).

What keeps the credential safe is where it travels and that it works once: it
is only ever in the URL fragment (never sent to a server, a proxy log or a
`Referer`, and removed from the address bar before the page renders), it is
single use, and it lives at most two minutes. The session's own rules are
defence in depth on top of that, not the protection itself. It is
**cookie-only**: its token is accepted as this browser's cookie (never readable
by scripts) and refused as `Authorization: Bearer`. Its changes (any request
other than `GET`, `HEAD` or `OPTIONS`) must also say they come from this
Cloud's own page, with an `Origin` equal to the Cloud's origin or
`Sec-Fetch-Site: same-origin`, which every current browser (and the desktop
app's Chromium) sends; a request with neither is a `403`. Anyone holding the
token can still set those headers themselves. A browser sign-in window is never redeemed by
`/api/pair`, by an app, or by `/api/auth/pair` without `browser: true`; a
browser sign-in never redeems an ordinary pairing window or a typed code. So an
ordinary pairing link is still one click on the pair page.

Anyone with a Cloud can make a sign-in link for their own Cloud and send it to
someone else. The page says whose Cloud it is before anything happens, and
nothing is redeemed without **Continue**.

The fragment leaves the tab's address bar and its history entry, but the
browser's global history may still list the address it opened. By then the
credential is spent (single use) or expires within two minutes.

The web UI's pages are sent with `Content-Security-Policy: frame-ancestors
'none'`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`
(`serveStatic`, `server/index.ts`): no other page can frame them. Nothing
frames the web UI: the desktop app shows it in its own window.

## Let My Cloud use this Mac

The Cloud is home: bots and chats live there. The person's Mac is a computer
the Cloud can borrow while it is awake. Lending is off until the person turns
it on, and it exists only between their own desktop app and their own Cloud
home. Other users (desktop only, self-hosted, hosted team workspaces) keep
computer sharing exactly as before: off unless a maintainer sets
`features.sharedComputers` by hand.

### What the person sees

In **Settings → later.dog Cloud**, the **My Cloud** card has a **Let My Cloud use
this Mac** switch under **Open My Cloud** (it is part of connecting, not
a dialog). Turning it on shows what can be lent; each change applies at once,
with no confirmation. The switch and the chosen scopes are the consent.

- **Folders**: chosen with the folder picker. Read-only by default; **Can
  edit** lets bots create files and overwrite them, but only after reading the
  current version (the overwrite is checked against its hash), change exact
  text in a file, and delete a file or an empty folder. A whole-file write is
  at most 256 KiB; an exact edit works on text files up to 25 MiB. No symbolic
  or hard links. The home folder and anything above it cannot be chosen.
- **Apps and screen**: bots see the screen and use apps as the person, through
  this app's own computer control (the signed app holds Accessibility and
  Screen Recording; the Cloud never does). This is broad by nature, since it
  reaches anything those apps can, and the switch says so. It needs local
  computer control set up first.
- **Terminal**: a Mac signed in to later.dog Cloud lends its home folder,
  its apps and a terminal. Commands run as the person, in the shell setup
  their own Terminal has (see below).

The switch can be turned on before the first **Open My Cloud**; lending
starts once this Mac is signed in to the Cloud. Lending runs while the app is
open: quitting it (or the Mac sleeping) only pauses lending, and it resumes
when the app runs again with the switch still on. Below the choices, **Activity
on this computer** lists every request the Cloud made, refused ones included.

On a Mac, a menu bar item stays while lending is on. Its title is empty while
nothing is happening, **In use** (or the dog's name) while the Cloud runs
something, and starts with **Watched** or **Controlled** while one of the
person's devices has the Mac's screen open, with a menu line naming that
device. **Controlled** means its pointer, keys or clipboard arrived in the last
ten seconds. The Mac asks a quiet viewer whether it is still there inside the
screen stream and closes the screen after thirty seconds without a word, so a
viewer whose connection died behind a relay does not stay listed.

The pictures a dog's live preview takes are not a person watching, but they do
leave the Mac for the Cloud, which shows them to the person's signed-in devices.
While they are going, and for a few seconds after the last one, the menu says
**My Cloud is getting a live picture of this Mac's screen**, under the title
**Live picture** when there is nothing else to name.

**Stop screen sharing** in that menu, or the **Screen sharing** switch under
lending in Settings, closes every open screen, refuses new ones and stops the
live preview, and is remembered until the person allows it again. A stop takes
effect even when the choice can't be saved, and the failure is reported; allowing
takes effect only once it is saved. Lending and dog work go on. On other
computers the item shows only while the Cloud is running something.

**Turn off for this Mac** stops lending at once, as turning the switch off does:
the Cloud is told, a running action is cancelled (the computer-control transport
is closed and the screen lease released), and nothing more runs. An action an
app had already started may still finish.

### How it is enforced

On the Mac (the authority; `electron/computer-sharing.mjs`,
`electron/shared-computer-access.mjs`):

- **Outbound only.** Electron main dials the Cloud's HTTPS address with this
  app's own session cookie and a per-grant 256-bit secret; there is no
  listening port. The Cloud can only answer the Mac's long poll.
- **Bound to the account and the machine.** The grant records the Cloud
  account id and the machine's origin from the verified Cloud session
  (`cloud-account.mjs`), and the Cloud home's environment id on first contact.
  Signing out of later.dog Cloud, another account signing in, the Cloud moving to
  another machine, or another server answering at that address ends lending
  and switches it off (turning it back on is the person's choice). A Cloud
  sign-in that must be renewed pauses lending; a minute's re-verification or an
  unreachable Admin does not. The server must say it is a Cloud home
  (`cloudHome: true`) and this Mac's session there must be one of the owner's
  admin devices. Lending never reads the maintainer flag and it never goes to
  any other server.
- **Every operation is checked against the grant here**, whatever the server
  says: the folder must be lent, writes need **Can edit**, screen actions need
  apps and screen. Jobs are validated against the server's schema first.
- **What folders never reach**, read-only or not: this app's data and grants,
  keys and sign-in stores (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`,
  `~/.claude`, `~/.codex`, keychains, browser profiles and cookies…) and places
  that run code (`~/Library/LaunchAgents`, git and shell configuration,
  `~/.local/bin`), decided by filesystem identity rather than spelling. Writes
  inside any `.git` directory are refused.
- **Screen tools and their arguments are an allow-list**
  (`electron/lent-screen-tools.mjs`), derived from the local driver's own
  schemas: observation and input only. The driver's tools that work outside
  the screen (uploading a file by path, recording or replaying to a path,
  configuration, installing, DevTools, killing a process, raising permission
  prompts) are refused and hidden, and so is every argument that names a path,
  a command line or a port: screenshots come back inline (never
  `screenshot_out_file` or `debug_image_out`), `launch_app` takes no extra
  arguments or inspector port and opens only `http`/`https` addresses, and a
  cursor image cannot be read from a path. Any other argument is refused, and
  the tool list the Cloud sees shows only what is accepted.
- **Activity log**: `lending-activity.jsonl` in the app's data folder, owner
  only: time, action, folder and relative path or tool name, and whether it
  ran. Never contents, output or typed text. The app only ever appends to it
  (never through a link); a full file of 500 entries is moved to
  `lending-activity.jsonl.1` intact. No folder or screen argument reaches it.

### Working on code on the Mac

A bot works in a repository on the Mac through the same lending, with the
tools a coding agent needs (`electron/mac-commands.mjs`,
`electron/mac-search.mjs`):

- **Commands** run under `/bin/bash -c` with the person's login environment,
  read once per app session from their shell (`$SHELL -ilc`, so `PATH` has
  Homebrew, nvm and the rest; a shell that hangs falls back to a plain
  environment after 6 seconds), in the folder the bot names with `cwd`.
  `GIT_TERMINAL_PROMPT=0` keeps git from waiting for a password nobody can type.
- **Long commands keep running.** A command answers within the time the bot
  asks for, at most 30 seconds. If it is still going, the answer says so with
  a command id and the command carries on in the background; the bot reads
  the new output with `command_output`, types into it with `command_input`
  and stops it with `command_stop`. Builds, test runs and pushes work this
  way. The Mac keeps the newest 1 MiB of unread output per command, runs at
  most 12 at once, forgets finished ones after an hour, and stops them all
  when lending stops or the app quits. If the bot's turn ends while it is
  still waiting on a command, the command is stopped.
- **Exact edits** (`edit_file`) swap one exact piece of text, or every
  occurrence when asked, in a text file; the text must be found, and found
  once unless every occurrence is meant. Never in a binary file or inside
  `.git`.
- **Search** (`search_files`) runs ripgrep when the Mac has it and `grep`
  otherwise, as a separate process with a 20-second limit, skipping `.git`,
  `node_modules` and other generated folders. It refuses a folder that holds
  protected places, such as the whole home folder.
- **Delete** (`delete_file`) removes a file or an empty folder, never the lent
  folder itself, never a protected place, never inside `.git`.
- **Several at once.** The Mac runs up to 6 actions side by side (screen
  actions one at a time) and starts each as soon as it arrives, checking that
  it is still wanted in parallel. The Cloud queues up to 8 per Mac.
- **Older apps.** The Mac lists the actions it supports when it connects
  (`x-laterdog-computer-actions`). The Cloud gives an app that lists none only
  the original six (`list_files`, `read_file`, `write_file`, `run_command`,
  `computer_tools`, `computer_call`) and tells the bot to ask the person to
  update later.dog for the rest.

On the Cloud home (`server/shared-computers.ts`, `server/index.ts`):

- Lending is on for every Cloud home, with no maintainer flag.
- Only the owner's admin sessions (the Admin's signed pairing gives the
  desktop one) can lend.
- The server refuses operations outside the scopes the Mac registered before
  queuing them, never retries an operation with an unknown outcome, and never
  substitutes its own files for an offline Mac.
- Only turns that act for the owner may use the lent Mac
  (`server/cloud-lending.ts`): a conversation the owner started from one of
  their own devices (a live session with admin scope), a room only the owner
  and their own dogs write in, work one of those turns hands a teammate
  (delegation, coordination, a room handoff, however deep) and the turn that
  resumes with its results, a scheduled run of a routine the owner wrote or
  last rewrote from one of those devices, or a run of it the owner started by
  hand or one of these turns started (`run_now`). Never a webhook-started run
  (its payload comes from outside), a guest's conversation or routine (a
  device paired with chat-only access), a routine someone else rewrote, work
  a guest's or a webhook's turn hands on, however deep, a local process on
  the Cloud, or a turn the owner stopped. A turn with no request line of its
  own (a resumed or delegated turn, a room turn) is judged by the
  conversation it runs in. A conversation qualifies only while the owner
  opened it and it holds nobody else's words, anywhere in it, before or
  during the turn: one line from a guest or a local process (sent, queued,
  steered or handed in, or history imported with a move), one card answer
  from someone else, one report of a routine the owner did not write, or
  one message a webhook posted (a webhook that posts to chat writes into
  the bot's Updates conversation), takes that conversation out of lending
  for good, because a resumed session carries everything said in it. In a
  home with only the owner's own devices, lines from the owner's own dogs (a
  delegation, a question from a teammate) and the prompt of a run of the
  owner's own routine count as the owner's; a webhook run's prompt, or one
  of a routine someone else wrote, never does. A conversation a guest opened
  (and named) is never the owner's, whoever writes in it. The bot is told "Someone else wrote in this
  conversation, so it can't use your Mac. Start a new conversation to use it."
  and the lending switch says the same. The owner's own edits count as theirs,
  and the harness's own automatic card settlements do not count. A
  routine stops being the owner's once anyone else edits it in any way (its
  instructions, schedule, results destination or whether it is on); the
  owner rewriting its instructions makes it theirs again. A bot whose
  **Computer** setting is off cannot use lent apps and screen.
- On a Cloud home only the owner's own devices (admin sessions) can answer a
  card or remember an approval; a guest can read along but never answer.
- A guest writes only in conversations it opened: it cannot send into the
  owner's conversations (not even steer a line into a running turn), and it
  renames, edits, compacts, switches versions of or deletes only its own. Only
  the owner's own devices change a bot's name, title, description, standing
  instructions or notifications (a guest keeps its picture and voice), rename
  the owner's rooms, change a conversation's approval
  level or a bot's default model, or point a routine's results at the owner's
  conversations. On a guest's device (or one of the owner's paired with
  chat-only access) the composer of any other conversation is replaced by a
  **New conversation** button.
- A conversation a guest opened (or a guest's routine opened for its
  results, or a room a guest opened) runs in Ask whatever the bot's own
  level: no Auto reviewer, no Full access, no saved command answers for it
  (judged by the conversation the turn runs in, a room's for a room turn,
  never by whichever of the bot's conversations is active).
  So does a room turn whose latest line from a person is a guest's, and any
  work a guest's turn hands a teammate (delegation, coordination, a room
  handoff), however deep. A delegation or a question to a teammate runs in a
  new conversation of the guest's own on that teammate, never in the owner's
  conversation with it, and is never folded into a turn running there. It
  works in a folder of its own, never the bot's
  project folder the owner's conversations share, and a card it raises
  never offers "always allow". One that already ran in another folder keeps
  it, except a conversation a revoked session opened: it is unpinned at boot,
  so its next turn works in a folder of its own.
- A guest's turn gets no shell and reads nothing outside its own folder, on
  every engine; an engine that cannot run it that way refuses it with one
  line, before anything is recorded. On a personal Cloud that line speaks to
  the owner, since only what came before is confined: for a routine, "This
  routine was made before this update. Open it and save it once to run it
  with full access."; for a conversation, that it is from before the Cloud
  was only theirs, and to start a new one:

  | Engine | A guest's turn |
  | --- | --- |
  | Claude Code (2.1.257 or newer) | `--restricted` and only Read, Grep, Glob, Edit, Write and WebSearch: no Bash, PowerShell or WebFetch; reads outside its folder refused outright (`blockReadsOutsideWorkingDirectories`, plus deny rules); the folder's own `.mcp.json` and settings never load; only the harness's own MCP tools are pre-allowed, every other call asks the owner. The session's `init` must list no command-running tool, or the turn stops. An older Claude Code refuses. |
  | Codex / ChatGPT (codex-cli 0.159) | no environment (`environments: []`: no `exec_command`, `apply_patch` or `view_image`, and calls to them are refused), `features.shell_tool`, `unified_exec` and `view_image` off and web search disabled, proven in `config/read` before the turn starts, or the turn refuses. |
  | API models (OpenAI-compatible, MiniMax, Mistral, Grok API) | no shell or file tool on the machine at all; every MCP call asks the owner. |
  | Cursor, Qwen, Gemini, Hermes, Pi, OpenCode, Grok Build, Antigravity, Droid, Kimi, a custom ACP engine, Boat | refused: each runs its own shell or reads files outside its folder without asking in Ask (Qwen, Gemini, OpenCode and Pi could have it switched off; that needs a separate process per guest conversation, a follow-up). |
- Everything the owner's own devices write carries one owner identity, so
  pairing a device again (or revoking one) never makes the owner's earlier
  conversations someone else's. A guest never carries it.
- On a Cloud home a request from the machine itself without a session (a
  bot's shell, any local process) is only a service, whatever
  `LATERDOG_LOOPBACK_TRUST` says: it may reach the health check, the Slack
  worker's guarded routes and a turn's own capability routes, decline a card
  and nothing else. It cannot open a pairing window, change a setting or a
  bot, or answer a card.
- A bot's memory and its other conversations reach every one of its turns,
  so on a Cloud home later.dog keeps what a conversation the owner did not
  write produces out of them:
  - memory capture skips such conversations, and they leave no line in the
    bot's daily log;
  - the bot's memory tools (`memory_update`, `memory_log`) refuse to write from
    them, and a turn there is told its memory is read-only, to leave
    MEMORY.md and the files under `memory/` as they are;
  - recall, the recent-work brief and, in a turn that may use the Mac, the
    session tools (`session_search`, `session_read`) draw
    only on conversations the owner alone opened and wrote in (a title is
    words too);
  - a room only the owner and their own dogs write in is theirs, and so is
    the work the owner's own turn hands a teammate, in a conversation or a
    room, and the turn that resumes with its results, also when the owner
    wrote again in the meantime;
  - on a Cloud home memory is never read through a link.
- What this cannot stop: any conversation whose bot can run commands without
  the owner approving (Auto or Full access, or a remembered command), a
  guest's included, controls the Cloud machine: it can change other bots'
  files and these records. A file edit or command in a conversation the
  owner did not write can still change the bot's memory or instruction
  files, and the owner's later turns read them, including turns that may use
  the Mac.
- Not covered yet: a bot can still pass words from a conversation the owner
  did not write to other bots through rooms and `coordinate_bots`, and a turn
  that may use the Mac can still read room names and routine listings
  through its tools.

### What the Cloud can see: `GET /api/shared-computers`

For the Cloud UI and the next step (placing a step on the Mac, "Waiting for
your Mac"). Client scope; on a Cloud home only the owner's own devices (admin
sessions) see the lent Mac and a guest sees an empty list; elsewhere a session
sees only its own person's. No secrets, no local paths.

```json
{ "computers": [ {
  "id": "5b3e…", "name": "MacBook-Pro",
  "online": true, "busy": false, "lastSeenAt": 1790000000000,
  "scopes": { "folders": [ { "id": "9f1c…", "name": "Plans", "write": false } ], "terminal": false, "screen": true }
} ] }
```

`online` is false once the Mac has not polled for 40 seconds (asleep, app
closed, offline); the entry stays until lending is stopped, the Mac's session
ends, or 14 days pass. The list is in memory and empty after the Cloud
restarts, until the Mac registers again (within seconds of being online).
Server code can call `sharedComputers.status(principal)` directly. Bots use
the `list_shared_computers` and `shared_computer` tools, and read and send
texts and email on the lent Mac with `read_texts`, `send_text` and
`send_email` ([texts-and-email.md](texts-and-email.md)).

### See this Mac's screen from your phone

A lent Mac can show its screen to the person's own devices: the phone
(Settings → Devices → the Mac → See the screen), or the later.dog app on
another computer (Settings → Your Macs → See the screen; the Mac the app runs on is not offered its own
screen: `GET /api/computer-screens` marks `here: true` on the Mac whose screen line is signed in as the
asking session). It opens the way a cloud computer's screen opens: the link is
the key, and there is no Mac password and nothing to turn on in Sharing.
later.dog streams the screen itself (`server/laterdog/computer-screens.ts`,
`electron/mac-screen.mjs`, `electron/mac-screen-engine.mjs`).

- **One step on the Mac.** later.dog needs macOS's permission to record the
  screen (Privacy & Security → Screen & System Audio Recording) and to control
  the Mac (Privacy & Security → Accessibility). The first time someone opens
  the screen while one is missing, the Mac shows macOS's own prompt for it
  (once each time later.dog starts) and the viewer says which switch to turn
  on; later.dog never changes either setting. later.dog Dev runs under `node`,
  so on a Mac that runs Dev those two switches belong to `node`.
- **Outbound only.** While the Mac is lent to its Cloud home, it keeps one
  WebSocket line open to `/api/computer-screens/<computer id>/relay`, signed in
  as the Mac's own session with the grant's secret, exactly as the internet
  tunnel is. Its first message says whether the screen is ready and, when not,
  what it needs (`screen`, `control`, `screen-and-control` or `locked`) and the
  app to turn on. Only when someone opens the screen does the Mac start its
  stream on that line, and it then opens a fresh line for the next viewer. A
  viewer that comes while that fresh line is on its way waits up to 5 seconds
  for it instead of hearing the Mac is away, and a join in those 10 seconds
  after a line was given out is let in. When the Mac wakes from sleep (its
  clock jumped more than 30 seconds between two checks 5 seconds apart), it
  ends the screens it had open and dials a fresh line at once, since a line
  from before sleep can be dead without either end hearing it close. Nothing
  on the Mac listens to the internet.
- **The stream.** The Mac app speaks the same screen protocol a cloud
  computer's screen does, so the phone and the desktop viewer open both with
  the same viewer. A hidden window captures the main display at up to 30
  frames a second; each time the viewer asks for more, the Mac sends only the
  64-pixel squares that changed since its last answer, as JPEG pieces, and a
  new screen size when the display changes. The viewer's pointer and keys
  become the Mac's own mouse and keyboard events: clicks, double-clicks,
  drags, right-clicks, scrolling, typed text in any language as the text
  itself, and Command and Control shortcuts as the keys that type those
  characters on the Mac's current keyboard layout (a digit that no key gives
  with Command keeps its place on the number row; Control with a letter that no
  key types alone or with Command takes the key the layout's Control table
  gives it; otherwise a character the layout has no key for, or only one that
  Command reads as another letter, presses nothing, and so does a mark or a
  letter without capitals that could only go as a screenshot shortcut, Command
  and Shift on a 3, 4 or 5 key that is not its own on a US keyboard). The
  stream names itself `later.dog layout-keys`, which tells the viewer it may
  send those shortcuts. Text copied on either side reaches the other. The
  display stays awake while a screen is open. later.dog Dev runs the capture
  in its own Electron helper and passes on why a screen stopped.
- **Who can open it.** `POST /api/computer-screens/<id>/join` answers only a
  session of the owner's own devices (admin scope, same origin), never a
  guest, a dog or a process on the home. It returns a link
  `/api/computer-screens/desktop/<id>/<expiry>.<token>/` that the phone and the
  desktop viewer open like a cloud computer's. The desktop app opens it as
  `/desktop-viewer#screen=<link path>&name=<Mac>` on the origin
  of the page that asked, whatever address the link names (later.dog Dev's page
  is served by this checkout and reaches the home through its proxy, so the link
  names the home while the page is local), in its viewer window
  (`desktop-viewer:open-mac`, which takes only that page on the page's own
  origin) or in a new browser tab; that page needs
  no sign-in, since the link is the key, and refuses a `screen` that is not one
  of these link paths: `websockify` carries the screen,
  `status` says `running`, `sleeping` (the Mac has no screen line and none is on
  its way: asleep, app closed, offline; it says so as soon as the line closes,
  even while the Mac's lending still counts it online) or `error` with the
  words for what the Mac needs. The desktop viewer asks `status` when a screen
  closes and, while it still says `running`, asks again up to three more times
  1.5 seconds apart, because the line a viewer used can close a moment before
  the Mac's waiting line does. The token is 32 random bytes kept
  only in the home's memory; it ends after 30 minutes, when the session that
  asked for it ends, or when the home restarts. An open screen closes within 5
  seconds of the session ending or lending stopping.
- **Plain words when it can't open.** The join answers 409 with what the Mac
  needs: "later.dog needs permission to see this Mac's screen. On the Mac,
  open System Settings → Privacy & Security → Screen & System Audio Recording
  and turn on later.dog.", the same for Accessibility ("…to control this
  Mac…") or for both, "This Mac is locked. Unlock it, then try again.",
  "Update later.dog on this Mac to see its screen here." (a Mac whose later.dog
  is older than its own stream), or "This Mac isn't connected to your later.dog
  Cloud right now. Wake it and keep later.dog open on it." When an open
  screen closes, the phone and the desktop viewer read `status` and say which
  of these it was, or that the 30-minute link ended. `status` asks the Mac's
  waiting line afresh, as the join does, so a screen closed because the Mac
  locked or a permission was turned off says so. An open screen closes within
  a second of the Mac locking. A Mac whose line stays up but does not answer
  that question within 2.5 s, as when its lid closes, counts as away in the
  join, in `status` and to a viewer until anything is heard from it again; an
  answer that arrives late still counts. The desktop viewer reads "Connecting
  to the desktop…" while it asks, then puts the reason in a card titled "Can't
  reach <Mac>'s screen" with Try again, as the phone does; an ended link gets
  no Try again, and a Mac that is still there leaves "Desktop disconnected". A
  Mac whose lid just closed keeps its line up until the Cloud's ping misses
  (25 to 50 seconds); a screen opened then gets no answer, so after 8 seconds
  the Cloud closes it as away (4002) and stops counting the Mac as renewing
  its line, and `status` and the next join say "isn't connected" at once. A
  viewer that came while the Mac was meant to be renewing its line (later.dog
  Dev's desktop viewer connects twice) waits 5 seconds for the fresh line;
  when none came, the Cloud drops the renewing mark too. A Mac that dialed a
  fresh line but never opened its screen closes the viewer as not ready
  (4001).
- `GET /api/computer-screens` lists the owner's lent Macs with `online`,
  `screen` (true, false or null when unknown), `need` and `app`.

Limits: the Mac must be awake with later.dog (or later.dog Dev) open; a closed
lid without an external display sleeps it. A locked Mac can't be unlocked from
the viewer. Only the main display is shown. The screen is for clicking and
reading, not for video. Emoji can't be typed from the viewer's keyboard; paste
them through the clipboard. Verified on this Mac on 2026-12-13: the real
stream from later.dog Dev's helper through the viewer showed the screen, and
clicks, a double-click, a drag, a right-click, scrolling, typed text with
accents and Japanese, Command shortcuts and the clipboard both ways all
reached the Mac.

## The person's iPhone

While later.dog is open on the owner's iPhone, the app lends the phone to their
dogs the same way a Mac lends itself: it registers, long-polls for work and
posts each answer back (`server/laterdog/phone-desk.ts`,
`server/routes/phone-desk.ts`). Only the owner's own signed-in phone can
connect (an admin session), and only the owner's own conversations can use it.

| Route | What it does |
|---|---|
| `POST /api/phone/device/connect` | `{ id, name, can }`: the phone's install id, its name and the jobs this build of the app can run. `x-laterdog-phone-secret` binds the later calls to this run of the app |
| `POST /api/phone/device/:id/poll` | Waits up to 20 seconds and answers `{ job }`, `{ id, kind, arguments }` or `null` |
| `POST /api/phone/device/:id/result` | `{ jobId, ok: true, result }` or `{ jobId, ok: false, error }`; answers over 200 KB are refused |
| `POST /api/phone/device/:id/disconnect` | The app went to the background |
| `GET /api/phone/device` | The owner's phones: `id`, `name`, `online`, `can`, `lastSeenAt` |

Dogs get four tools. `read_phone` reads the calendar, reminders, contacts or
location; it is read-only and never asks. `add_to_phone` adds a calendar
event or a reminder and `change_on_phone` changes one or ticks a reminder off,
by the id `read_phone` gave; both ask like any other action. `nearby_places`
finds places of a kind (coffee, gas, pharmacy…) or by name around the phone's
latitude and longitude or an address, closest first, from OpenStreetMap's
public search (Overpass for kinds, Nominatim for addresses and names; set
`LATERDOG_OVERPASS_URL` or `LATERDOG_GEOCODE_URL` to use other servers). It
needs no phone job, never asks, and keeps OpenStreetMap's attribution line in
its answer. Jobs belong to the person,
so whichever of their phones is open takes them. When none is open, the home
sends a notification ("Wants to check your calendar. Open later.dog to let
it.") and waits up to a minute for the app to open; past that the dog is told
to say it needs later.dog open. iOS asks for each permission the first time
a dog needs it. If the app closes or restarts with a read in hand, the read
is asked again; an add is never replayed, and the dog is told to check
before adding it again.

A phone is online while it has polled in the last 40 seconds. Phones are
remembered in `known-phones.json` for 30 days, as long as the phone's sign-in
lasts. A phone whose app predates these modules registers with an empty
`can`, and dogs are told it needs the next version of the iPhone app.

## The image

The `Dockerfile`'s `cloud-home` target shares the server image's runtime
layers (Node, Chrome's libraries, agent-browser and its Chrome) and adds:

- Caddy (`deploy/cloud-home/Caddyfile`), as the only listener the network can reach
  (`0.0.0.0:8080`);
- Grok Build (`/usr/local/bin/grok`) from xAI's own installer, pinned by
  `GROK_VERSION` to the version the Grok driver is verified against. The
  build fails if the installer cannot be reached, rather than shipping an
  image whose Grok sign-in cannot run; `--build-arg GROK_VERSION=` leaves it
  out on purpose;
- Cursor's CLI (`/usr/local/bin/cursor-agent`, unpacked to `/opt/cursor-agent`)
  from Cursor's own download, pinned by `CURSOR_VERSION` (the build Cursor's
  installer named on 2026-10-16). The build checks `cursor-agent --version`
  prints that version; `--build-arg CURSOR_VERSION=` leaves it out. This pin
  has not yet been built or signed in to on a real Cloud home;
- the engine CLIs from `CLOUD_HOME_ENGINES` (default Claude Code 2.1.316 and
  Codex 0.163.0, pinned so an image build installs known versions);
- the app files, root's, with `server/cloud-home-start.ts` (bundled to
  `dist-server/cloud-home-start.js`) as the entry point. The build fails if
  any file under `/app`, or Caddy, is not root's or is writable by others.

```sh
docker build --target cloud-home -t laterdog-cloud-home .
```

The app files are the last layers, so an image built from a later commit
differs from the previous one only in those (a few MB) unless Chrome, an
engine, Grok's pin, or the Node base image changed in between.

At boot the launcher, running as root, hands the volume's mount point to the
`dog` user, binds the volume to this machine as `dog`
(`/data/.laterdog-cloud-home.json`; another machine's volume, or an unmarked
volume with data on it, is refused), and runs two children as `dog`: the
server on `127.0.0.1:8799` (webhooks on `127.0.0.1:8800`) and Caddy on
`:8080`. It stays a small root supervisor: if either child exits, both stop
and Fly restarts the machine. The one exception: after a restore commits
(Copy this computer here, below), the server exits with code 75
(`server/restart.ts`) and the launcher starts only the server again.
On a Cloud home the server logs an uncaught exception or unhandled rejection
with its stack before it exits, and its memory (`process.memoryUsage()`, its
heap limit, free memory, the cgroup v2 limit and usage, and the kernel's
`oom_kill` count from `/proc/vmstat` once it is above zero) at start, every
five minutes, when its rss passes 75% of the container's limit and when its
heap passes 75% of the heap limit (`server/laterdog/home-health-log.ts`). The
launcher (`server/cloud-home-start.ts`) logs how the server or the edge ended
(exit code or signal, how long it ran, the `oom_kill` count), a stop it was
asked for, and any part it had to end with SIGKILL. All of these lines also go,
timestamped, to `/data/.laterdog/home-health.log`, which keeps its newest
128 to 256 KB and is saved with the rest of the home, so they survive the
container being replaced. The launcher starts the server with
`--report-on-fatalerror`, `--report-exclude-env` and `--report-exclude-network`,
so a fatal error such as running out of heap leaves a Node.js report without
the environment in `/data/.laterdog/fatal-error-reports/`; the launcher keeps
the three newest each time it starts the server. The exclusions are flags
because Node.js ignores `process.report.excludeEnv` set at runtime when it
writes a report for running out of heap. The Cloudflare runtime's
`deploy/laterdog/home/runtime/run.mjs` logs the launcher's exit code and
signal before its last save.

The machine's secrets (`LATERDOG_CLOUD_BOOTSTRAP_SECRET` and the relay tokens
`LATERDOG_CLOUD_BOAT_TOKEN`, `LATERDOG_CLOUD_VOICE_TOKEN`, `LATERDOG_CLOUD_DECIDER_TOKEN`)
arrive as the launcher's environment, from the Fly app secrets the Admin
sets. The launcher never puts them in a child's environment, because
`/proc/<pid>/environ` keeps a process's starting environment for anything
running as the same user to read. It writes them to the server over an
inherited pipe (`LATERDOG_CLOUD_SECRETS_FD`). The server reads it and closes it
as its very first step (`server/cloud-secrets-boot.ts`, its first import),
before any other module loads, so no process it starts inherits the pipe.
The server's environment is built from an allow-list: the process basics,
what the image sets and the parts of the boot contract that are not secret
(`serverEnvironmentAllowed`). Anything else, a secret the platform adds
later included, never reaches it; the launcher logs the names it left out,
never their values. The launcher's own environment and memory belong to
root, out of `dog`'s reach. A server started without the pipe (tests,
development) reads them from its environment and says so in its log.

The launcher runs and trusts only code `dog` cannot change: the image
makes `/app` root's and not writable by anyone else, and the launcher
refuses to start if Node, itself, the server's entry point, Caddy or its
config (or any folder above them) is not root's, is writable by others, or
is on the volume. Only the `/data` volume is `dog`'s.

`HOME=/data`, so `~/.claude`, `~/.codex`, `~/.grok` and later.dog's own
data (`/data/.laterdog`) persist on the volume.

### Why the server stays on loopback

`server/request-auth.ts` treats an unproxied loopback request on a Cloud
home as a service, never the owner (see above), and the server never binds
a public interface. Caddy
(`deploy/cloud-home/Caddyfile`) forwards every request with `X-Forwarded-Proto:
https` and `X-Forwarded-For`, so the server sees each one as remote: it needs
a paired session, whatever `Host` it claims. Caddy trusts `Fly-Client-IP`
only from Fly's private ranges; that address feeds the pairing lockout, never
authorization. Apart from `/api/health`, Caddy answers only for the machine's
own name (`LATERDOG_PUBLIC_URL`) and refuses any other `Host`.

### Fly

The Admin creates the machine through the Machines API (this repository carries no
`fly.toml`); a manual deploy uses the same shape: `internal_port = 8080`, `force_https`,
no auto-stop, one machine always running, a volume `laterdog_home` at `/data`,
restart policy `always`, and an HTTP check on `GET /api/health` (it answers
`{"app":"laterdog"}` with no session). Each customer's app lives in its
own Fly private network, so no machine can reach another's over 6PN.

## Boot contract

Set by laterdog-cloud's provisioner (`server/cloud-machines.ts`). Any of the
first four switches the server into Cloud home mode; then all of them are
required and the whole contract is validated. A partial or invalid contract
stops the server before it serves, with a message that names the variable and
never echoes a secret.

| Variable | Fly | Value |
| --- | --- | --- |
| `LATERDOG_CLOUD_ROLE` | env | `home`. (`desktop` belongs to the Cloud desktop image and is refused here.) |
| `LATERDOG_CLOUD_MACHINE_ID` | env | The Admin's machine id (a UUID). Binds the volume. |
| `LATERDOG_CLOUD_ADMIN_URL` | secret | The Cloud origin, exact `https://`, e.g. `https://cloud.later.dog`. |
| `LATERDOG_CLOUD_BOOTSTRAP_SECRET` | secret | 43 base64url characters (256 bits): the key the Admin signs pairing requests with. |
| `LATERDOG_PUBLIC_URL` | env | The machine's exact `https://` origin, `https://<app>.fly.dev`. |

- The machine must not also carry `LATERDOG_ADMIN_URL`, `LATERDOG_ADMIN_WORKSPACE` or
  `LATERDOG_ADMIN_MEMBERSHIP`: a Cloud home is a personal server with pairing codes
  on, not a hosted team workspace with portal membership.
- `HOME=/data` and `LATERDOG_HOME=/data/.laterdog` are set by the image.
- The server keeps the secret in memory and removes it from its environment at
  startup; no engine or tool it starts ever inherits it.

### No model gateway

later.dog Cloud includes no AI, so the contract has no model gateway. If a Cloud
home is ever given `LATERDOG_HOSTED_MODEL_URL`, `LATERDOG_HOSTED_MODEL_TOKEN` or
`LATERDOG_HOSTED_MODELS` (an Admin from before this decision set all three), it
still boots, logs one warning naming the variables (never their values), and
ignores them:

- the launcher drops them from the server's environment, and the server drops
  them from its own at startup, so no engine or tool ever sees them;
- the portal workspace model policy (`server/hosted-models.ts`) stays off on a
  Cloud home whatever they hold, so no instance is routed to a gateway;
- no `included.*` or other read-only instance is served; the person's own
  engines are the only way to a model.

### Included Boat computers, voice and decisions

Pro includes Boat cloud computers, ElevenLabs voice and the decision model
(TypeSafe's Jev, [decision-model.md](decision-model.md)) with no key to paste.
For each service the Admin has configured, it also sets:

| Variable | Fly | Value |
| --- | --- | --- |
| `LATERDOG_CLOUD_BOAT_URL` | env | `https://cloud.later.dog/api/cloud/services/boat/api/box/v1`, the Admin's Boat relay. It keeps Boat's own `/api/box/v1` ending. Bots use it only for cloud computers, as a tool on their own engine; no turn runs on Boat's own agent, so nothing calls its `/prompt`, `/events`, `/prompts/{id}` or `/interrupt` routes. |
| `LATERDOG_CLOUD_BOAT_TOKEN` | secret | This machine's Boat relay token (`box_laterdog_…`). It is not a Boat key and works only through the relay. |
| `LATERDOG_CLOUD_VOICE_URL` | env | `https://cloud.later.dog/api/cloud/services/voice/v1`, the Admin's voice relay. Sharper dictation also posts finished voice notes to `<LATERDOG_CLOUD_VOICE_URL>/speech-to-text` in ElevenLabs' shape; until the relay serves that route, dictation keeps Apple's on-device text. |
| `LATERDOG_CLOUD_VOICE_TOKEN` | secret | This machine's voice relay token (`laterdog_voice_…`). |
| `LATERDOG_TTS_DEFAULT_VOICE` | env | An ElevenLabs voice id, used until the person picks a voice or another speech provider in Settings. |
| `LATERDOG_CLOUD_DECIDER_URL` | env | `https://cloud.later.dog/api/cloud/services/decider`, the Admin's Jev relay. It is a Jev base URL, used as it is: the decider adds `/v1/systemone`, the relay's only route, so every included decision goes to exactly `<LATERDOG_CLOUD_DECIDER_URL>/v1/systemone`. |
| `LATERDOG_CLOUD_DECIDER_TOKEN` | secret | This machine's decision relay token (`laterdog_decide_…`). It is not a Jev key and works only through the relay. |

A service is included only when both its URL and its token are set
(`server/included-services.ts`). The real Boat, ElevenLabs and Jev keys stay
on the Admin, which checks the subscription, the monthly caps and which
computers belong to this machine on every request.

- **The person's own key always wins.** An included token is a fallback, used
  only while the person has no key of their own: none saved in Settings
  (`box.token`, `tts.key`, `decider.key`) and no `BOX_TOKEN`, `LATERDOG_TTS_KEY`
  or `LATERDOG_JEV_API_KEY` in the environment. Adding a key switches to it at
  once; removing it falls back to the included service again (for Boat, once
  that key's cloud computers are deleted: removing a Boat key that still has
  computers is refused). The choice is made on every request.
- **Each credential goes to one place.** The relays know only the Admin's
  accounts, so an own key goes only to the provider (`LATERDOG_BOX_API`,
  `LATERDOG_ELEVENLABS_API` or `decider.baseUrl` when set, for development and
  tests, else Boat's, ElevenLabs' and Jev's own APIs) and an included token
  only to its relay, whatever those settings say.
- **The decision relay takes two requests, and the app sends it nothing
  else.** Through the included token the app sends only room routing's
  request (one question `answer`, a choice with the fixed instructions in
  `server/decider/room-routing.ts`, and state keys `room`, `humans_in_room`,
  `bots_in_room`, `new_message` and, when there are recent lines,
  `recent_messages`) and the Settings key check's fixed request, within the
  relay's caps (a body of at most 64 KiB, a state of at most 24,000 bytes as
  JSON). `server/decider/relay.ts` checks each request before it is sent; one
  that does not fit is not sent, and the room falls back as for any other
  decision-model failure. Any other decision job, now or added later, uses
  only the person's own Jev key until the relay accepts it too.
- **Included decisions are on until switched off.** While the decision model
  runs on the included token, its master switch counts as on unless the person
  switched it off in **Settings → Decision model**; an explicit off always
  wins, and switching it back on needs no key. The per-job switches keep their
  defaults, so rooms set to Auto ask who answers, and new rooms start on Auto,
  as with a saved key. An own Jev key is on once saved, as anywhere else, and
  clearing it falls back to the included decisions without switching them
  off.
- **An included token is never the person's key.** It is never written to
  `config.json`, never sent to a client (Settings sees `configured` and
  `included: true`, and says "Included with your Cloud plan"), and Settings never
  verifies, rotates or clears it. The decision model's **Test** button, with
  no key pasted, makes one tiny call through the relay, never to Jev
  directly. Boat's account-change rules still apply: adding an own Boat key
  while included cloud computers exist is refused until they are deleted,
  because the new account cannot reach them.
- **What holding the tokens does and does not do.** The server receives the
  tokens over the launcher's pipe, never its environment, keeps them in
  memory, and they are on the credential list. So no process the server
  starts inherits them, including tools that copy its environment as it is
  (the browser, docker, ssh, MCP bridges), and no process finds them in the
  server's `/proc/<pid>/environ`. They are still in the server's memory, and
  that is the remaining exposure: the server runs as `dog`, like every
  engine, so a process running as the same user that may trace it (the
  kernel's ptrace policy, `kernel.yama.ptrace_scope`, decides) could read
  them there. That is why a guest's turn gets no shell (above); the complete
  fix is engines under a user of their own. A relay token is only this customer's own later.dog Cloud
  allowance: it works only through the Admin, only on this machine's cloud
  computers, voice and decisions, and only up to the monthly caps.
- A refusal from the Boat or voice relay (for example, the month's cloud
  computer hours are used up) is shown as the relay's own message. A resume
  that fails with a server error is retried on the next poll, as Boat asks.
- A refusal from the decision relay (401 for an unknown token, 402 without an
  active subscription, 429 over the month's cap or a rate limit, 502 or 503
  upstream) never reaches a turn: as with any decision-model failure, the room
  does what it would without it (its lead answers). Only **Test** shows it,
  as a fixed sentence.

## Pairing: the Admin's signed request

`POST https://<app>.fly.dev/api/cloud/pairing`

```http
POST /api/cloud/pairing
Content-Type: application/json
x-laterdog-cloud-timestamp: 1790000000
x-laterdog-cloud-nonce: <base64url, 16–128 characters>
x-laterdog-cloud-signature: v1=<base64url HMAC-SHA256(LATERDOG_CLOUD_BOOTSTRAP_SECRET, canonical)>

{"label":"later.dog app (Cloud)","ttlSeconds":300}
```

where `canonical` is

```text
v1\n<timestamp>\n<nonce>\nPOST\n/api/cloud/pairing\n<base64url SHA-256 of the raw body>
```

`200`:

```json
{ "code": "ABCD-EFGH-JKLM", "credential": "laterdog_pair_…", "expiresAt": 1790000300000 }
```

`code` and `credential` are two encodings of **one ordinary pairing window**
(`server/sessions.ts`): single use, admin and client scopes, redeemed at the
machine's existing `POST /api/auth/pair`.

With `"purpose":"browser"` and `"owner":"<the account's email>"` in the body
(the Cloud page's **Use in your browser**, above), the machine opens a browser
sign-in window for that owner instead and answers

```json
{ "credential": "laterdog_pair_…", "expiresAt": 1790000120000, "purpose": "browser" }
```

`ttlSeconds` then defaults to and is capped at 120. Only
`POST /api/auth/pair` with `browser: true` and `cookie: true` redeems it, and
only by `credential`. A machine from before this ignores `purpose` and answers
with an ordinary window and no `purpose`; the Admin then discards it and does
not open the browser.

| Status | Body | Meaning |
| --- | --- | --- |
| `401` | `{"error":"invalid_signature"}` | Wrong key, tampered request, or malformed headers. Counts toward the per-source pairing lockout. |
| `401` | `{"error":"stale_request"}` | Timestamp more than 300 s from the machine's clock. |
| `401` | `{"error":"replayed_request"}` | Nonce already used in the last 10 minutes. |
| `429` | `{"error":"rate_limited","retryAfterSeconds":n}` | Too many bad signatures from this source. |
| `400` | `invalid_body`, `invalid_label`, `invalid_ttl`, `invalid_purpose`, `invalid_owner` | Not a JSON object; label not plain text of 80 characters or fewer; TTL not a positive integer; `purpose` present and not `"browser"`; `owner` missing on a browser sign-in, or not one email address of 254 characters or fewer in printable ASCII with exactly one `@` and no `<` or `>`. |
| `405`, `415` | | Not a POST; not JSON. |

Rules the machine enforces: the signature is checked first, in constant time;
the timestamp within ±300 s; each nonce refused for 10 minutes; `ttlSeconds`
defaults to 300 and is capped at 600; nothing about the request (headers, body
or code) is logged. Nonces live in memory, so a restart forgets them; a
captured request is still bounded by its five-minute timestamp window and TLS.

## What the desktop reads from the Admin

The desktop polls `GET /api/cloud/desktop/session` with its personal device
token (`Authorization: Bearer omc_…`). Contract version 1 adds:

```json
"cloud": { "state": "ready", "origin": "https://laterdog-u-1a2b3c4d5e6f.fly.dev", "pairingAvailable": true }
```

- `null` or absent when the account has no machine; the app then shows nothing new.
- `state` is `setting_up`, `ready`, `stopped`, `payment_problem` or `failed`.
  `origin` is required for `ready`. Any other state (including the retired
  `allowance_used`) is treated as no machine. Other fields, such as a retired
  `allowance`, are ignored.

Optional, additive fields the app reads when the Admin sends them (an Admin
without them works as before; a malformed one is dropped, never the machine):

- `cloud.setup: {step, slow}` while `setting_up` (`step` is `reserving`,
  `storage`, `starting` or `checking`): the app shows the same four steps as
  the Cloud page, and says when setup is slow.
- `cloud.retryAt` (ms) when `failed`: the time of the next automatic try.
- `cloud.disk: {gb, maxGb}`: the volume now and the most the plan lets it grow
  to. Only with it does a copy to the Cloud count on a larger disk (and ask the
  Admin to grow it, below). Without it the app assumes nothing: a copy is measured
  against the Cloud's free space today, and one larger than the Cloud's whole
  disk says "tell us and we'll make room", never "remove files" or "try again".
  The Admin should send it together with `POST /api/cloud/desktop/disk`.
- `cloud.purchase: {state: "confirming" | "held", plan, paidAt}`: a payment
  received but not yet linked to this account. While it is there, the app shows
  "payment received" and offers nothing to buy. It never activates anything.

How the app holds the answer (`electron/cloud-account.mjs`): it asks every
minute (every 15 seconds while the Cloud is set up or a payment is linked),
and an answer counts for 15 minutes, never past the plan's own `expiresAt` or
the device token's. A failed check keeps the last verified answer, so the plan,
the Cloud card and Connect never blink; after two failures in a row the
snapshot says `checking`. Only a longer outage makes it `unavailable`, and even
then the plan last verified is named (`lastPlan`, display only, kept beside the
encrypted credential as `planHint`; it activates nothing). When the device
token reaches its `expiresAt`, or the Admin itself answers `401`/`403` with
its JSON `{error: "invalid_token"}`, the app asks the person to **Sign in
again** (one step, the plan unaffected) instead of offering a plan. A `401` or
`403` page from anything in between (Cloudflare's bot check, a proxy), or any
other refusal, is a failed check like a dropped connection: it never ends the
sign-in. Nobody signed in with a paid plan, in payment trouble, with a payment
being linked, or whose state is unknown is offered a plan anywhere in the app.

In the Server menu, **My Cloud** goes through the same connection as
**Open My Cloud** (no pairing code to type); when it cannot, the app
opens **Settings → later.dog Cloud**, which says the next step. In the desktop app a
`/pair#code=` link connects without a second click; a browser still asks. On a
Cloud home the pairing page says where its connection starts (the environment
descriptor's `capabilities.cloudHome`).

On the person's own Cloud, open in the app's window, **Settings → later.dog Cloud**
shows the plan read only (`cloud-plan:*`: its name and whether it is active,
**Manage in your browser** and **Switch to this computer**). It is listed only
on a later.dog Cloud home (`config.cloudHome`), never on another server open in the
window. Main answers it for the Cloud this account verified, or last verified
while a check is failing or the sign-in has ended (`myCloudOrigin`, the rule
the Cloud's microphone uses too), so that page says
"checking" or "sign in again on your computer" rather than an error; where the
app cannot vouch for the Cloud it only says the plan is managed in the app on
the computer.

**Open My Cloud** first asks the machine whether this app is already
signed in there (`GET <origin>/api/auth/session` with its cookie). If not, it
calls `POST /api/cloud/desktop/pairing` (same device token) and expects
`{"cloudContractVersion":1,"origin":…,"code":…,"expiresAt":…}` for the same
origin, with `expiresAt` at most ten minutes away. It then adds or selects the
**My Cloud** server entry and opens `<origin>/pair#code=<code>`, the same
pairing-link flow as Connect to a server. The code stays in main-process
memory for that one navigation: never on disk, never in a renderer. A
malformed session summary or grant is treated as none.

## Copy this computer to your Cloud

The Cloud receives this computer's workspace the way every server the person
adds does: **docs/copy-workspace.md** is the one reference (where it is, what
moves and what stays, how it copies, Swap back, the restart, security). This
section is only what the Cloud adds.

- **The Admin's grant.** Main signs in to the Cloud through the Admin: it
  opens a single-use pairing window for the signed-in owner
  (`POST /api/cloud/desktop/pairing`, `pairHome`), so the copy on sign-in
  can run before the Cloud was ever opened in this app. No session in the
  window yet is therefore not a block on the Cloud, as it is on other servers.
- **No copy button.** The copy starts by itself on sign-in
  (`electron/cloud-auto-move.mjs`) and shows only as the quiet line at the
  bottom of the window. Because main verified this Cloud through the Admin
  (`cloudPageSenderAllowed`), not on the Cloud's own word, it goes there at
  once, only into an empty Cloud.
- **Disk growth.** Every Cloud starts at 10 GB; a plan whose disk grows grows
  it as it fills, up to the plan's maximum. Before anything is exported the app
  measures the copy (`moveFit`, with the Cloud's own `volumeBytes` from
  `GET /api/cloud-move`) against the plan's largest disk only when the Admin
  says how far it grows (`cloud.disk`): if it fits only once the disk grows, it
  asks the Admin to grow it now (`POST /api/cloud/desktop/disk {sizeGb}`,
  answered `{disk: {gb, maxGb}}`; `404` means this Admin cannot, so the app
  says "tell us and we'll make room" with no "try again"; `409`/`422` over the
  plan) and waits until the Cloud reports the room (only a timeout or no answer
  says "try again"). Not enough room says "make room on your Cloud" when the
  disk could hold it, "a plan with a larger disk" only when the copy is larger
  than the plan's whole disk, and never that on Max, the largest. No other
  server's disk is grown or measured against a plan.
- **The restart.** The Cloud's launcher (`server/cloud-home-start.ts`) starts
  only the server again on exit 75, and startup settles who owns what came
  (`server/cloud-owner.ts`): a copied routine is the owner's.
- **Older Clouds.** A Cloud from before Copy to My Cloud answers `404` and the app
  says it has not updated yet; one from before any server could receive a copy
  still receives one from this app (its routes are the same).

## Security summary

- The server never listens on the network; only Caddy does, and nothing it
  forwards is the loopback owner.
- Pairing windows are opened only for a request signed with the machine's
  secret, fresh and never replayed; each window is single use and short lived.
  A browser sign-in window lives at most two minutes, shows whose Cloud it is
  and is redeemed only on **Continue**, and travels only in a URL fragment the
  web UI removes from the address bar before it renders. Its session is
  cookie-only and makes changes only from requests its browser marks as
  same-origin: defence in depth, not the protection itself.
- A sleeping Cloudflare home starts only for a request carrying something the
  home Worker can check without starting it (`deploy/laterdog/home/src/wake-guard.ts`):
  a session token or session cookie, a webhook URL's secret, or anything
  while a pairing it handed out is still open. Everything else gets the
  resting page, and a stranger's request to an awake home is answered without
  keeping it awake. With `HOME_WAKE_GUARD=learning` (the default) any
  well-formed credential counts, and the home remembers each one it has seen
  the server accept; `owners` counts only those, seen in the last 30 days.
  A home sleeps 30 minutes after its person's last request.
- The web UI's pages cannot be framed and send no `Referer`.
- Device names are stored without control or bidirectional-formatting
  characters.
- The signing secret is removed from the server's environment at startup and
  is never passed to engines or to Caddy.
- There is no platform model gateway: stray `LATERDOG_HOSTED_*` settings are
  ignored with one warning and never reach the server's environment or an
  engine. Every model call uses the person's own sign-in or key.
- A volume binds to one machine and is never adopted by another.
- Each customer's app lives in its own Fly private network.
- A lent Mac is reached only through its own outbound connection, within the
  scopes the person chose, which the Mac itself enforces (see "Let My Cloud use
  this Mac").

## Published image

Every push to `main` and every release tag publishes the home machine image as
`ghcr.io/woodbeary/later-dog-cloud-home`, tagged `latest` (main only), `sha-<commit>` and the release tag.
It is the `Dockerfile`'s `cloud-home` target for the same commit, with Grok and the current Claude Code and
Codex installed. The Docker workflow's summary prints the digest. Set it in the Admin as
`LATERDOG_CLOUD_HOME_IMAGE=ghcr.io/woodbeary/later-dog-cloud-home@sha256:…`; changing it rolls the new image
out to existing machines one at a time, reverting automatically on a failed health check.
