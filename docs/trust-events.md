# Oracle Trust Events (WebSocket)

Trust events are pushed over the oracle WebSocket (`/oracle`). A domain
service calls `TrustEventsService.publish()` (the `TrustEventBus` interface in
`src/oracle/trust-events.ts`). The event is validated with Zod, written to the
snapshot hash `refract:trust-snapshot`, and published on the Redis channel
`refract:trust-events`. Every instance broadcasts only what it receives from
Redis, so delivery is consistent across instances. Without Redis config
(`REDIS_URL` / `REDIS_HOST`) the bus delivers in-process.

Today the only publisher is the claim dispute workflow
(`src/claim/dispute/dispute.service.ts`), which emits `trust.dispute`. The
other channels are deprecated. See [Channels and payloads](#channels-and-payloads).

## Envelope (schema version 1)

```json
{
  "id": "uuid",
  "version": 1,
  "type": "trust.dispute",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "payload": { "kind": "opened", "coverageType": "StablecoinDepeg", "disputeId": "uuid" }
}
```

Ops clients also receive `"internal": { "actor": "..." }`. See
[Authentication and redaction](#authentication-and-redaction).

Delivery is at-least-once; clients must dedupe by `id`. Breaking changes bump
`version`.

## Channels and payloads

### Emitted

| Channel         | Emitted by                                   | Payload                                                                                     |
| --------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `trust.dispute` | `DisputeService` on every dispute transition | `kind`, `coverageType`, `disputeId`. Ops clients also get `internal.actor`. |

`trust.dispute` `kind` values, in lifecycle order:

| `kind`         | When                                                                      |
| -------------- | ------------------------------------------------------------------------- |
| `opened`       | A dispute is filed against a payout decision                              |
| `under_review` | `open` → `under_review`                                                   |
| `upheld`       | `under_review` → `upheld` (final)                                         |
| `reversed`     | `under_review` → `reversed` (final)                                       |
| `withdrawn`    | `open` or `under_review` → `withdrawn` (final)                            |

`coverageType` is always set on emitted dispute events, even though the
schema marks it optional. Snapshot entries are keyed by `coverageType` (the
publisher passes no explicit key), so the connect-time snapshot holds only the
latest dispute event per coverage type, not one entry per dispute. To get the
current state of a specific dispute, call `GET /api/v1/disputes/:id`.

### Deprecated (no longer emitted)

No service publishes on these channels. Their payload schemas are still in
`src/oracle/trust-events.ts`, and subscriptions to them are still accepted,
so existing clients do not break. They will never receive an event, though.
Do not build new consumers on them.

| Channel          | Former payload                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `trust.source`   | `kind` (`quarantined`/`restored`), `feedId`, `coverageType?`, `reason?`                                                |
| `trust.feed`     | `kind` (`divergence`/`quorum_failure`/`confidence_change`), `feedId`, `coverageType?`, `confidence?` (0-1), `degraded` |
| `trust.coverage` | `coverageType`, `degraded`, `confidence?`                                                                              |
| `trust.pause`    | `kind` (`paused`/`resumed`), `coverageType?`, `reason?`                                                                |

## Authentication and redaction

Unauthenticated clients receive only the public `payload` (re-validated with the
Zod schema, which strips unknown keys). Ops clients connect with
`/oracle?token=<OPS_WS_TOKEN>` and additionally receive `internal`. The schema
allows `sourceId`, `detail`, and `actor`. `trust.dispute`, the only emitted
channel, sets only `actor`: the identity that filed or moved the dispute.

## Client protocol

- On connect the server sends
  `{"type":"snapshot","version":1,"timestamp":...,"events":[...]}` containing the
  latest event per subject, filtered for the client.
- Subscribe: `{"action":"subscribe","channels":["trust.dispute"],"coverageTypes":["StablecoinDepeg"]}`.
  Omitted/empty `channels` = all; omitted `coverageTypes` = all. The server
  replies `{"type":"subscribed","channels":[...]}`. Default after connect: all
  channels.
- Unsubscribe: `{"action":"unsubscribe","channels":[...]}`. No reply is sent.
- After the snapshot the server sends `{"type":"connected","message":"Refract oracle feed"}`.
  A message that is not valid JSON gets `{"type":"error","message":"invalid JSON"}`.
- The same socket also carries `{"type":"oracle_alert",...}` reading alerts,
  which are not trust events and ignore channel subscriptions. Clients should
  route messages by `type` and ignore any type they do not recognise.

## Slow consumers and liveness

Each connection has a bounded queue (`WS_MAX_QUEUE`, default 100) and a socket
buffer high-water mark (`WS_HIGH_WATER_BYTES`, default 64 KiB). On overflow the
oldest queued event is dropped; once the queue drains the server sends
`{"type":"resync_required"}`, after which the client should reconnect to get a
fresh snapshot. The server pings every `WS_HEARTBEAT_MS` (default 30s) and
terminates sockets that miss a pong.
