# `apps/websocket`

Real-time WebSocket gateway. Entry point: [`src/main.ts`](../../apps/websocket/src/main.ts). Default internal
port `53139` (see root [README.md](../../README.md)).

## Interactive reference

The API serves a WebSocket message catalogue and dashboard test console at `/v6/docs` (locally,
`http://localhost:53136/v6/docs`, WebSocket tab). Download the AsyncAPI 3.0 document from
`/v6/docs/asyncapi.json`; HTTP contracts are available alongside it in `/v6/docs/openapi.json`.
See [the API developer reference](./api.md#interactive-developer-reference) for session setup.

## Two kinds of connections

Both connect to the same `WebSocketServer`. The handshake stores a verified connection type, which the
connection handler consumes once:

- **GMod server** — headers `id` + `token`, checked against `@gmod/domain-server` (`server.isValidToken`).
  Missing, malformed or invalid addon credentials are rejected without falling back to dashboard
  authentication. Tracked in `clients.server`; a newly authenticated connection replaces the previous
  socket for that server. The current addon waits for `addon.ready` and uses correlated `addon.request` /
  `addon.response` exchanges. Its operations go directly to shared models; no HTTP request is made by the gateway.
- **Dashboard client** — query parameter `ticket`, consumed by
  [`@gmod/domain-auth/authSessions.ts`](../../packages/domain-auth/src/authSessions.ts). The resolved
  application session supplies the Discord identity; durable bearer tokens in WebSocket URLs are rejected.
  Tracked per socket in `clients.client`, with its exact session and allowed guild/server IDs.

The dashboard first obtains its session and CSRF token through `GET /v6/auth/session`, then requests
`POST /v6/auth/ws-ticket` with the session cookie and `X-CSRF-Token`. Each connection attempt needs a new
ticket. Tickets have a maximum lifetime of 30 seconds, bounded by session expiry, and Redis atomically
consumes them with `GETDEL`; only their hash is used in the Redis key. HTTP bearer clients can also request
a ticket. Supplied browser origins must pass the shared origin check.

Dashboard startup follows the application session identity without subscribing to socket state. A
transport closure retries after 1, 2, 4, 8, 16 and then 30 seconds, with up to 500 ms of jitter; repeated
initialization and same-session profile or expiry refreshes preserve that delay. The failure counter
resets only after a connection stays open for 10 seconds. Logout cancels retries, and an explicit
restart or a different session discards the previous connection and its retry state.

## Sessions, permissions and connection lifecycle

Multiple tabs may connect using the same session, and multiple sessions may belong to the same account.
Closing one socket removes only that socket. Every dashboard message and outgoing delivery revalidates
the exact application session. A timer also revalidates idle sockets at least every 60 seconds, or sooner
at their current expiry. Validation enforces inactivity/absolute deadlines, revocation, privacy erasure
and the parent session of a delegated login. WebSocket traffic does not extend an application session;
authenticated HTTP activity handles the sliding inactivity deadline.

After delegation expiry, an HTTP session check can return `actor_session_available` with a CSRF recovery
token. Returning to the original account uses the explicit HTTP impersonation-end endpoint, followed by
a fresh ticket for that account; the gateway never switches the socket's identity in place.

All replicas subscribe to `gmi:auth:session-revoked` (`{sessionID, discordID}`) and immediately close sockets
for that session and its delegated children. They also subscribe to `gmi:privacy:revoked` and close sockets
whose subject or delegation actor is the erased account. Durable validation remains authoritative if a
revocation publication is missed.

Guild/server permissions are resolved on connection and checked again before scoped operations when
their local snapshot is at least 30 seconds old. The underlying Discord guild cache lasts 120 seconds.
Discovery and server IDs follow the shared dashboard rule: Discord administrator plus an enabled
recorded in-game rank, or the community owner/linked active buyer exceptions. Every scoped delivery
also rereads the durable Steam link, purchase and target-server rank/configuration; the 30-second
snapshot cannot preserve a revoked game rank or purchase. Console delivery removes an unauthorized
viewer and stops capture when no authorized viewers remain.
Discord member/role/ownership changes invalidate shared revisions and notify all gateways; each scoped
operation also checks the durable revision, so a missed notification cannot preserve an old snapshot.
Revision checks fence pending lookups. The provider grant is checked before cached rights are returned.
A temporary permission lookup failure clears the socket's allowed IDs and delays its
next lookup by five seconds. A `server_status` request must name an allowed server, and its response goes
only to the requesting socket. Live pushes also require an allowed server ID.
Closed or revoked sockets cannot be registered after pending authentication or permission lookups.
The dashboard discards live status on transport loss and never applies another server's status.

Addon console execution uses `wsPanelRcon` for the dashboard and `wsAuthorizedRcon` for Discord,
with an expiry and request ID. The gateway accepts
`addon.command-result` only on a ready, reauthenticated addon connection and binds it to the actual
server before completing its pending result. Socket delivery alone does not confirm console execution.
The dashboard submits commands through the CSRF-protected v6 console endpoint. Fresh dashboard
authorization requires Discord administrator permission and a linked Steam account with a recorded
rank enabled in the target server's `ig_adminRank`; the Discord owner and the buyer of an active
purchase linked to that community are exceptions. No player connection is required. The API also
checks `console.rcon` and derives the actor from the authenticated session, including
support delegation, and binds each UUID to that actor, subject account, server and command digest
for ten minutes. The addon accepts this panel command only from its authenticated backend connection.
Discord's separate `wsAuthorizedRcon` retains its linked-player and live administrator-rank checks. A detailed
outcome distinguishes an explicit refusal from uncertain delivery; the original boolean Discord
adapter remains available. Console text and native command output are separate from this acknowledgement.
Pending acknowledgements match the exact server, request ID and command method, so the two RCON
paths cannot complete or block each other's pending outcomes. Update the gateway and addon for
`wsPanelRcon` before exposing dashboard execution through the matching API/website release.

Application login remains independent of the Discord OAuth grant. The dashboard distinguishes these
close codes:

| Code   | Meaning                                                            | Dashboard handling                                                                        |
| ------ | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `1008` | Application session revoked, expired or unavailable as an identity | Refresh the HTTP session before reconnecting.                                             |
| `4003` | Discord grant requires reconnection                                | Keep the application session and drafts; stop reconnecting until Discord is reauthorized. |
| `1013` | Temporary session or permission-service failure                    | Retry with backoff and a new ticket.                                                      |
| `1001` | Service restart                                                    | Reconnect with a new ticket.                                                              |

Both connection types receive a ping every 30 seconds. A socket that has not answered with a pong by the
following heartbeat is terminated. Socket closure and graceful shutdown remove heartbeat and session
timers.

## Cross-replica delivery

`apps/websocket` runs multiple replicas in production (target `2/2`, see
[deployment/swarm.md](../deployment/swarm.md)). A given GMod server's socket lives in the memory of exactly one
replica. When another app wants to push to that server (`@gmod/infra-websocket/queues.js` →
`wsSendToServerQueue`), a BullMQ worker here first tries local delivery; if the client isn't connected to
_this_ replica, it re-publishes the payload on the Redis pub/sub channel `ws:send-to-server:broadcast` with a
`requestId`, and every replica that owns that connection tries to deliver it and increments a short-TTL Redis
ack key (`ws:send-to-server:ack:<requestId>`) that the original worker polls for up to 600ms.

`wsSendToAllClientsOfServerQueue` fans out to every authorized dashboard socket scoped to a given server
(`serverAdminListID`), including multiple tabs, with session and permission checks before delivery.
Its BullMQ worker publishes the message on `ws:send-to-clients:broadcast`; every gateway replica
subscribes and delivers to its own sockets. The publishing replica uses that same subscriber path,
without a second local send. Each replica independently revalidates sessions, erasure state and
guild/server permissions before delivery, so receiving a broadcast does not grant access.

These live notifications use Redis pub/sub without replay or a delivery acknowledgement. Clients
can retrieve available log history through HTTP after missing notifications during a disconnection
or Redis outage; this is not an automatic replay on reconnect. The queue does not make an individual
dashboard notification durable.

Server status uses shared Redis presence rather than the gateway's local connection list. Each
authenticated addon connection owns a unique member in `ws:server-presence:<serverID>`, with a
90-second lease renewed on heartbeat pongs. Redis supplies the clock and atomically removes expired
members before reads/renewals. A connection close or gateway shutdown removes only that connection's
member after any in-flight renewal completes. Closing an older socket therefore cannot remove its
replacement's presence or recreate its own lease. A crashed gateway's last lease expires within
90 seconds, so status can briefly remain connected after an unobserved process failure.

## Structure

```text
src/
  main.ts             WebSocketServer, verifyClient auth, connection handlers, BullMQ workers,
                      Redis broadcasts, graceful shutdown.
  serverPresence.ts   Per-connection Redis leases shared across gateway replicas.
  index.ts
```

Connection handling and BullMQ workers are the natural seams for a further split if `main.ts` grows.

## Addon request protocol

The [addon transport contract](../packages/addon-transport.md) documents the shared schema, operation
allowlist, delivery guarantees, player relay and release order. `src/addonGateway.ts` handles frame
limits, credential revalidation, correlation, duplicate IDs, bounded concurrency and sanitized errors.
The Lua addon uses a bounded FIFO and reconnect backoff; sent-but-unconfirmed requests are never
replayed automatically. `save_config` / `config_save` remain narrow compatibility paths, with local
credentials stripped before strict business-settings validation.

Player uploads arrive through the authenticated dedicated-server socket after the Lua relay validates
and rebuilds their actor identity. Console live output is size/rate bounded and forwarded only after
checking console capability; recipient sessions and server permissions remain revalidated.

## Temporary server console viewers

The server dashboard's `/console` page uses the shared authenticated dashboard socket. It sends
`console_subscribe` with `{serverID}` on open and every 10 seconds while mounted, and
`console_unsubscribe` on navigation, page close or a server/socket change. Subscription acknowledgements
use `console_subscription`; output uses `console_live_exporter` with the server ID and plain text.
Both server-administration rights and the existing `console.rcon` capability are required.

`consoleStreams.ts` binds a single server subscription to each socket UUID. Redis viewer leases join
tabs across gateway replicas and expire after 30 seconds without a browser renewal. Leaving one tab
removes only that viewer. The last viewer triggers `wsConsoleStream` with `enabled:false, expiresAt:0`.
The owning gateway responds to viewer-change publications and reconciles every five seconds; it also
cleans subscriptions on session revocation, permission loss and shutdown. Reads never renew viewers.
Delivery checks the viewer's current identity and permissions rather than broadcasting console text
to every server dashboard.

An updated addon handles `wsConsoleStream` and temporarily sets `gmInte.config.consoleLiveExporter`
and `gmInte.enableConsoleLiveExporter`. `enabled:true` includes an absolute Unix-millisecond expiry,
bounded to 30 seconds. Lua resets both flags to false on expiry, disconnect, credential replacement,
startup and shutdown; saved configuration always stores false. This covers a crashed browser or
gateway even when no unsubscribe reaches the addon. Normal closure uses the immediate disable;
abnormal loss can take up to the remaining lease to stop capture.

Console text travels over ephemeral Redis pub/sub, without BullMQ job retention, database history
or replay. Lua captures `print`, `Msg`, `MsgN` and `MsgC`, with bounded chunks, queue and output rate;
native engine/binary output is outside these hooks. The frontend keeps at most 2,000 lines and
128 Ki characters as text, supports follow/clear, and discards its buffer on scope changes. Deploy
the website, gateway and updated addon together to enable this feature; older addons can still
connect, but cannot execute `wsConsoleStream`.

Run the gateway tests, including an actual loopback WebSocket with mocked feature stores:

```bash
node_modules/.bin/vitest run apps/websocket/test --config apps/websocket/vitest.config.ts
```

## Run it

```bash
bun run websocket:dev
```

## Server abuse guard

Each game-server connection keeps its in-memory cap (600 frames per 10 s, then close 1008). Since a
closed server reconnects immediately, the shared [server guard](../packages/infra-redis.md#server-abuse-guard-srcserverguardts)
adds limits that span replicas and reconnects:

- `verifyClient` refuses a banned server after its credentials check, with HTTP 429 and `Retry-After`.
- Each connection, each authenticated addon request (config pushes counted apart) and each rate-limit
  cut are recorded. A request from a banned server gets `429 server_temporarily_banned`, then close 1008.
- A ban published on `ws:server-guard:ban` closes that server's socket on every replica. It is logged
  once, as `server_temp_banned`, by the replica that issued it.
- The `wsSendToServer` worker asks the guard before any permission lookup: commands to a banned server,
  past the flood breaker or repeating the same idempotent payload are dropped (`command_dropped`,
  logged once per streak).

The API's `serverValidator` applies the same ban to the HTTP fallback. Guard errors never disconnect a
server (fail open). Addon config pushes (`/config` over the gateway) are saved with `origin: 'addon'`
and are never echoed back as `wsEditSetting`, which is what fed the 2026-12-21 loop.

## Dashboard request budgets

Authenticated dashboard sockets accept text frames up to 16 KiB, at most 30 messages per 10-second
window and two concurrent metadata operations. Binary/oversized frames and excessive cadence close the socket
with 1008 before JSON parsing or identity/provider reads. Polls beyond the two in-flight operations
are ignored without disconnecting a healthy client when a provider is slow. Each accepted handler releases its slot after
success, failure or early return. Server-status identifiers are bounded to 255 safe characters before
a community permission lookup. Addon transport frames keep their separate contract and limits.

Addon JSON bodies additionally cap individual collections at 512 entries and the complete decoded tree
at 32,768 nodes before recursive entity validation, retaining the 12 MiB frame/string budget for captures.
