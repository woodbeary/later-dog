# Peer approval outcomes

Run the focused regression tests and the isolated HTTP workflow:

```sh
pnpm exec vitest run server/peer-approval.test.ts server/thread-aware-bots.e2e.test.ts server/room-coordination.e2e.test.ts
```

The owner's own dogs never get a peer-approval card: in the owner's workspace,
`coordinate_bots` sends at once even when `approvePeerComms` is on. The card is
kept only for a hosted or shared-sign-in workspace and for conversations a
guest drives. Unit tests advance the production fifteen-minute deadline with
fake timers.

The checks cover:

- User approval permits work; denial, expiry, and cancellation block it.
- Deleted peers and interrupted threads cancel approvals without attributing
  a decision to the user; late answers cannot revive settled requests.
- Ordinary chat's multi-target `coordinate_bots` preserves mixed denial/expiry
  results and sends no work when any required approval fails.
- Receipt metadata survives reload, while old receipts remain readable.
- A peer hidden and renamed while its approval is open is never dispatched;
  the failure receipt does not disclose its newly private name.

The fixture writes safe response/receipt evidence to
`<server-log>.peer-approval.json` alongside the shared launcher's retained log.
It stops its owned server before removing temporary app data. Evidence excludes
the internal bearer token and provider environment.

This proves server behavior, not native UI rendering or real-model reasoning.
