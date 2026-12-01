# oc-timer for OpenCode V2

This directory provides a separate Promise-plugin entrypoint for **stock**
OpenCode 2.3.2 and uses Bun's built-in SQLite. The repository-root
`src/index.ts` and its database format remain V1; do not point V2 at that
entrypoint.

## Install from source

Clone this repository and run `bun install --frozen-lockfile` inside `v2/`.
Register the `v2/` **directory** (not a TS file) in the V2 `plugins` array.
Keep the other entries and choose a stable namespace unique among servers
sharing a state directory:

```jsonc
{
  "plugins": [
    { "package": "file:///absolute/path/to/oc-timer/v2", "options": { "namespace": "my-stable-server-id" } }
  ]
}
```

Changing the namespace across restarts strands pending timers; reusing it on
different servers sharing state risks cross-server admission. The plugin
requires an explicit namespace because stock V2 does not expose a stable host
origin in its plugin context. Non-default workspaces fail closed: stock
`session.get` strips `workspaceID`, so their placement cannot be verified.
For sessions with a persisted agent, it must match the native invocation.
When the session omits `agent`, the native invocation must match the
location-scoped selected default (first selectable entry from stock 2.3.2
`agent.list`) before and after approval and again before admission. An empty,
unavailable or changed default fails closed; changing the default can defer
an already pending reminder until its original agent is selected again.

## Build the npm tarball

The package is named `@atacama-dev/oc-timer` and is not on the npm registry.
Run `npm pack` inside `v2/` to build the tarball locally. It includes the
plugin entrypoint, the scheduler, and this README.

## Tools and persistence

`wake_in(delay_seconds: 1..2592000, reason: 1..4000)` asks native `wake_in`
permission and binds to the invocation's session/agent and tool-call identity;
it accepts no model-supplied target. `wake_list()` returns up to 100 records
for that session; `wake_cancel(timer_id: UUID)` cancels only a pending record
owned by it. Each session may have at most 20 active timers. No recurrence.

SQLite state lives under `$XDG_STATE_HOME/oc-timer-v2` (or
`~/.local/state/oc-timer-v2`), separate from V1 and partitioned by namespace
and project/location. Reminder text is stored locally in plaintext. There is
**no V1 timer migration or activation**: V1 databases are neither opened nor
modified. Schema creation and `user_version` advancement are atomic; an
interrupted initialization can be retried without misclassifying a partial
store as V1. A genuine V1 database is rejected.

Only a running, initialized plugin polls; it recovers overdue pending timers
on restart, but no reminder runs while the server is off or its location is
unloaded. Deleted/moved/reverted sessions, agent changes, busy executions and
read failures defer pending timers. After the deadline, native
`session.synthetic` receives a frozen message ID with explicit
`delivery: "queue", resume: true`; it never steers a busy turn.

The scheduler atomically claims a dispatch. `accepted` means native admission
acknowledged matching inbox data, **not** that an agent completed an action.
A failure, interruption or mismatched acknowledgement after claim is
`uncertain` and is never replayed automatically: admission may have committed
before the error. Crashed claims become uncertain after two minutes. This is
neither exactly-once nor guaranteed delivery. Inspect the session before
rescheduling uncertain records. Cancellation cannot recall dispatched work.
Accepted/cancelled rows expire after 30 days, uncertain rows after 90.

## Verification boundary and provenance

`bun test` and `bun run typecheck` in `v2/` use the pinned published 2.3.2
plugin/schema/client types, mocked native calls and temporary SQLite stores.
The scheduler derives from V1 `src/scheduler.ts` at **oc-timer** commit
`8fbfc38b4f1e4b8016b0cb195d9dfa03a57f2009`. The stock plugin API was
checked against **upstream OpenCode 2.3.2** source commit
`c0ad18b402eb2827fc1ee71c171b1177b3fc02d1`; this is not an oc-timer
commit. The earlier paired-host migration prototype was consulted read-only;
its custom `ctx.host` and patched permission assertion are not used.

The previous native-host QA evidence was lost with an ephemeral worktree.
These reconstructed tests do **not** establish native-host admission,
restart or post-commit acknowledgement-loss behavior. Fresh credential-free
stock-host QA and independent review are required before deployment.
