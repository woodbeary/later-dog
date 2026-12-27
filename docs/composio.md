# Connect apps through Composio

later.dog uses one Composio project API key and one reusable Composio Session. That project key is the only Composio credential users need to provide. The Session enables Composio's multi-account mode with explicit account selection, so one later.dog installation can keep several Slack, Gmail, Calendar, or other accounts connected without silently replacing the first one.

## Packaged desktop app

1. Open the [Composio Dashboard](https://dashboard.composio.dev).
2. Select **Platform**, select or create a project, then open **Settings → API Keys**.
3. Copy a project key beginning with `ak_`.
4. In later.dog, choose **Apps** in the sidebar. Until a key is saved, Apps asks for one: paste it there.
5. Choose Gmail, GitHub, Slack, or another service. Enter a unique label such as `work` or `personal`, then finish the authorization in your normal browser.
6. To connect another account for the same app, choose **Add account**, give it a unique label, and finish the second authorization in your browser.

Under **Connected**, every account has its own row. **Disconnect** revokes only the account named on that row. later.dog asks for a label for every new account and configures Composio to require explicit selection when more than one account could run a tool; a new OAuth flow never silently becomes the default for an existing connection.

The desktop app validates the key before saving it. The key is encrypted using Electron's operating-system-backed `safeStorage`; the local JSON configuration stores only the non-secret Composio user and Session identifiers.

## Cloud homes

Every Cloud home gets connected apps from later.dog's broker (`cloudflare/composio-broker/`), never from the project key. The key lives only in the broker's `COMPOSIO_API_KEY` secret; a dog with a shell in its home cannot read it.

1. The home Worker derives the home's broker token from its own secret and the account id, so the token is the same after every restart, restore or move between computer sizes.
2. Before the home starts, the Worker hands the token's hash to the broker through the `COMPOSIO` service binding (the broker's `HomesApi` entrypoint, which is not reachable over the internet). The broker keeps one installation per account, `home_<account id>`, with one Composio user, `laterdog_home_<account id>`.
3. The home's server receives `LATERDOG_COMPOSIO_BROKER_URL` in its environment and `LATERDOG_COMPOSIO_BROKER_TOKEN` through the launcher's secrets pipe, never as an environment variable a dog's shell could read, and runs in managed mode: the Apps page on the phone and desktop asks the home, the home asks the broker for Connect Links, and dogs reach their tools through the broker's MCP proxy.

If the broker does not answer, the home starts without connected apps and tries again at its next start. A home that sleeps picks up new settings when it next wakes. An always-on home never sleeps, so it restarts into new settings once its person has sent nothing (no message, no typing, no change) for 30 minutes, no dog is working and no routine is due within 10 minutes. Reading and an open window do not count as sending. A home already running those settings just stays up. Changing the home secret changes every home's token; each home installs its new token at its next start and keeps its Composio user and connections.

later.dog uses Composio sessions (one per installation) rather than the personal MCP endpoint at `connect.composio.dev/mcp`. That endpoint serves one person's own AI client with their own consumer key; later.dog serves many people from one project, each with their own Composio user, accounts, labels and per-dog tool grants, which sessions provide.

## Scoped key permissions

A default project API key works without additional configuration. For a least-privilege scoped key, grant:

- **Sessions:** read and write
- **Toolkits:** read
- **Connected accounts:** read and write

Connected-account write access is required so **Disconnect** can revoke the upstream provider grant before removing the connection.

## Running from source

Set the key in the server environment:

```sh
COMPOSIO_API_KEY=ak_your_project_key pnpm dev:server
```

The browser-only development UI can also save a key to the owner-only `~/.laterdog/config.json` file. Using the environment variable is preferred for headless and shared development machines.

later.dog creates a stable random user identifier for the installation, stores the returned Session identifier, and reuses that Session across launches. No Gmail, GitHub, Slack, or other provider tokens are stored by later.dog; Composio owns their connection lifecycle.

Sessions created by older later.dog versions are upgraded in place by creating a multi-account Session for the same stable Composio user. Connected accounts belong to that user, so existing grants remain available while the new Session adds explicit multi-account routing. Each toolkit is capped at five usable accounts.

## Multiple Google and Slack accounts

Yes. Gmail, Google Calendar, Google Drive, and the other Google toolkits can each hold multiple labeled authorizations, and Slack can hold multiple labeled workspace/account authorizations. Accounts are scoped to the later.dog installation's stable Composio user and appear by alias and connected-account ID in **Apps**, under **Connected**.

If a provider or restricted Composio project policy prevents another authorization, the safe fallback is a separate later.dog installation/configuration with its own Composio user. Re-authorizing the same single-account Session is not a safe workaround: it can change which grant is selected. Do not share raw provider tokens or place them in bot prompts.

The hosted/managed connected-apps broker exposes the same account-aware response shape and account-specific removal routes as the self-hosted project-key mode; it does not send broker or provider credentials to the renderer.

## Permissions the default connection does not ask for

Each app you connect uses the Composio project's authorization for that app. Unless you set up your own, that is the Composio-managed one, which asks the provider only for Composio's default permissions. Some actions need more. In Gmail:

- **Filters, the vacation responder, IMAP and POP settings** need `https://www.googleapis.com/auth/gmail.settings.basic`.
- **Forwarding addresses, send-as aliases and delegates** need `https://www.googleapis.com/auth/gmail.settings.sharing`.

Without the permission, Google refuses the call with `403 ACCESS_TOKEN_SCOPE_INSUFFICIENT`. Reconnecting the account does not help: the consent screen asks for the same permissions every time. later.dog adds a note to that refusal, so the bot tells you what to change instead of retrying.

To grant the permission:

1. In the [Composio Dashboard](https://dashboard.composio.dev), open your project's **Auth Configs** and create an auth config for the app (for example Gmail) that uses your own OAuth app credentials.
2. Add the permissions you need to it, keep it enabled, and leave it available to Tool Router.
3. In later.dog, open **Apps** and reconnect the account. The consent screen now asks for the added permissions.

later.dog uses your project's own auth config for an app automatically, in place of the Composio-managed one. If there are several for the same app, it uses the most recently updated, and it skips disabled ones and ones turned off for Tool Router. Google may require your OAuth app to list the added permissions on its consent screen, and to be verified before people outside your organization can grant them.

On the later.dog Cloud plan, connected apps run through later.dog's managed connection service rather than your own Composio project, so you cannot add permissions yourself; ask later.dog support instead.

## Browser authorization recovery

The web UI reserves an authorization tab during your click, before requesting
the link. If the browser still blocks it, use **Open authorization page** in
the Apps modal or connector card. **Continue** / **Open again** reuses the
pending link instead of creating another account. Links stay in UI memory only;
after ten minutes, retry requests a fresh link, as required by
[Composio's connection lifecycle](https://docs.composio.dev/kb/guide/platform-connected-accounts).

If all existing accounts for that app are `INITIALIZING`, `INITIATED`, or
`EXPIRED`, an alias-less retry gets a unique `laterdog-retry-…` alias. It never deletes
or replaces an account: `EXPIRED` can also describe a formerly active grant.
Active or unknown states still require an explicit unique label, and the
five-usable-account limit remains. At that limit, inspect the account rows and
disconnect only an account you intend to revoke. Managed installations need
the updated broker as well as the updated app; this is not a client-side bypass.

## Renderer-neutral connection inventory

Desktop, web, and mobile clients can load the complete account inventory in one request:

```http
GET /api/connectors/connected
```

```json
{
  "configured": true,
  "services": {
    "gmail": {
      "connected": true,
      "pending": false,
      "status": "ACTIVE",
      "accounts": [
        { "id": "ca_123", "alias": "work", "status": "ACTIVE" }
      ]
    }
  }
}
```

This operation cursor-paginates both the Session toolkit state and the user's connected accounts directly. It merges no-auth toolkits and the Session-selected account with the full multi-account inventory, without deriving service slugs from marketplace cards, so account visibility is independent of catalog ordering and pagination. If a scoped project key can read the Session but cannot list raw connected accounts, the response safely falls back to the Session-selected and no-auth toolkit inventory rather than making those services appear disconnected. The managed broker provides the same behavior and response at `GET /v1/connectors/connected`; the local server adds the normal `configured: false` empty response when no connection service is configured. Responses expose only connected-account IDs, user-supplied aliases, and lifecycle status—never project keys, broker tokens, provider tokens, or write-only authorization fields.

The existing scoped `GET /api/connectors?services=gmail,slack` operation remains available for lightweight post-OAuth polling and backward compatibility.

## Per-bot tool grants

The workspace-level connections above say which accounts exist. A second, per-bot layer says which of an app's **tools** each bot may actually call. Open a bot's settings on the desktop, and under **Connected apps** each service can be set to:

- **All tools** — every tool the service offers (the wildcard grant).
- **An exact list** — only the named tools, such as GMAIL_SEND_EMAIL, shown as the granted count.
- **No tools** — the service is listed but grants nothing.

A bot with no grant record at all keeps the legacy behavior: every tool on every connected app it can see. Assigning the first grant switches the bot to exact-tool mode — a service not on the list grants nothing, even when the workspace is connected to it.

**Nothing changes until you assign.** Upgrading later.dog does not alter any bot's access: existing bots keep the all-tools default until someone edits their grants. An emptied grant list is deliberate and means "no tools on any connected app."

**Imported bots land with no grants.** Shareable packages and team imports never carry grants — an imported bot starts with connected apps off, and any grants it later gets are chosen by the importing workspace. Grants also never appear in exports; only the workspace's own private team backup keeps them.

Grants are enforced on the real tool names at call time (including batches inside the MULTI_EXECUTE meta-tool), the tool list offered to the model is filtered to the granted set, and every allow/deny writes a decision-log row. Refusals do not enumerate what else is granted. Paired phones see each bot's grants read-only in its profile (What this bot does → App tools); grants are assigned on the computer, never from a phone.

## Sending on your behalf

A tool that sends, posts, replies, invites or moves money shows one card before it runs: "Allow Gmail?", what it will send, Allow once and Skip. A payment, a message or post sent as you, and a delete or sharing change show that card with either Auto-review setting and on Full access, with no Always allow, unless the home's config sets `features.neverAskOnFullAccess` for its Full access dogs. Other outbound calls go out with no card in your own Cloud home for a Full access dog, or while Auto-review is off unless a webhook started the work; otherwise their card also offers Always allow, remembered for that dog and that app. Skip refuses the send and leaves that app unused until your next message. A batch across several apps always asks and has no Always allow. So does code later.dog cannot read (the remote workbench), except for a Full access dog on a home with `features.neverAskOnFullAccess`: it runs, and the chat keeps a "without asking" line with the code, keys and tokens masked. There is no daily send limit and no per-app access setting.
