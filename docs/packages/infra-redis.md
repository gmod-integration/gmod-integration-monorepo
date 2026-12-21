# `@gmod/infra-redis`

The shared `ioredis` client. One Redis instance, three jobs across the codebase:

1. **Cache** — short/medium-TTL caching of hot lookups (e.g. guild locale, Discord guild snapshots in
   [infra-bullmq](./infra-bullmq.md)).
2. **Pub/sub** — cross-replica delivery in `apps/websocket` (`ws:send-to-server:broadcast` channel + ack
   keys), see [docs/apps/websocket.md](../apps/websocket.md).
3. **BullMQ backing store** — [infra-bullmq](./infra-bullmq.md) and [infra-websocket](./infra-websocket.md)
   resolve connection settings through `@gmod/config/infrastructure.js`; BullMQ can use dedicated `BULLMQ_HOST`/`BULLMQ_PORT` overrides.

## Exports (`src/index.ts`)

- default export: the `Redis` instance (`REDIS_URL` if set, else host/port/db, resolved by `getRedisConfig()` from `@gmod/config/infrastructure.js`).
- `gracefulShutdownRedis()`.

## Addon traffic (`src/addonTelemetry.ts`)

The `@gmod/infra-redis/addonTelemetry.js` subpath records authenticated addon activity and reads
per-server telemetry in batches for platform monitoring. Its fixed 60-slot ring uses the Redis clock
to count requests received in the current and preceding 59 seconds, separately for HTTP and
WebSocket. Counter storage stays bounded for each server, regardless of request volume; inactive
metadata expires after seven days. Reads never extend retention or socket-presence leases.

Recording failures are contained in this telemetry helper. They do not introduce a new authentication
or request failure. The existing `server:<id>:version` and `server:<id>:last_request` cache entries
remain available to older consumers and provide metadata fallback when no telemetry has been
recorded yet. Versions are validated, and neither credentials nor request bodies are stored.
Unknown metadata and unavailable counters remain null; a successful empty counter read returns zero.
Collection is best effort: offline Redis is skipped, and a 250 ms wait limit plus a cap of 32 pending
commands prevents a stalled metrics store from accumulating work. Traffic can be undercounted during
an outage or saturation; these operational counters are not an exhaustive request ledger.

## Server abuse guard (`src/serverGuard.ts`)

`@gmod/infra-redis/serverGuard.js` holds per-server abuse state shared by every API and websocket
replica, so limits survive reconnects and load balancing. Signals are recorded only after a server
proved its token: nobody can get another server banned by spoofing its ID.

- **Inbound signals** (`recordServerSignals`): `request` (> 4800/min, HTTP and websocket combined),
  `config_push` (> 20/min, see `serverSignalsFor`), `connection` (> 30 per 5 min) and `rate_limited`
  (the gateway cut a connection for flooding). A signal costs strikes once, when its fixed window
  first exceeds its limit; `rate_limited` costs 2 strikes on every report.
- **Temporary ban**: 3 strikes within 15 minutes ban the server for 5 min, then 30 min, 2 h and 24 h
  for repeat offences within 7 days. The ban is written with `NX` (one ban when replicas race) and
  published on `ws:server-guard:ban` so each websocket replica closes its socket.
- **Outbound commands** (`guardOutboundCommand`, called once per `wsSendToServer` job): nothing is sent
  to a banned server; more than 6000 commands per minute trips a circuit breaker; an idempotent
  command (`wsEditSetting` for one setting, `wsRefreshPlayerAccess`) repeated with the same payload
  more than 3 times within 60 s is dropped. A changed value always passes. `firstDrop` lets callers
  log a streak once.

Limits sit far above normal traffic and every caller fails open on Redis errors. They were added after
the 2026-12-21 feedback loop, when one server received 528,800 identical `wsEditSetting` in 7.5 hours.
To lift a ban by hand: `redis-cli DEL ws:guard:<serverID>:ban ws:guard:<serverID>:strikes`.

## Temporary console viewers (`src/consoleViewers.ts`)

`@gmod/infra-redis/consoleViewers.js` stores one expiring sorted-set member per authenticated dashboard
socket and server. `renewConsoleViewer` refreshes a 30-second lease and notifies addon owners on
`ws:console-stream:changed`; `removeConsoleViewer` removes only that socket's member. The read helper
returns the latest unexpired viewer deadline without extending it. Console output is never stored.

The Redis clock decides expiry. An absolute invocation deadline prevents a delayed or replayed
activation from starting a fresh lease after timeout; late successful replies are compensated by
removing only the exact old lease, preserving a newer renewal. Clock differences above the short
acceptance window fail closed. Offline Redis is rejected instead of using its offline command queue;
waits are limited to 500 ms and 32 pending commands. The gateway disables export if viewer state
cannot be checked, and the addon independently expires its capture lease.

## Used by

Almost everything — `domain-*` packages for caching, `apps/websocket` for pub/sub, and indirectly via
`infra-bullmq`/`infra-websocket` for queues.
