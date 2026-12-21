# Operator Reputation Scoring and Consensus Weighting

Model version: `operator-reputation/v1`. Implementation: `src/oracle/reputation.ts`.
Wider design: [oracle trust architecture](./oracle-trust-architecture.md).

Reputation weights each oracle operator's contribution to a corroborated value instead of counting every source equally. A long-running accurate operator outweighs a new or mediocre one, and a new operator has no influence on payout-triggering feeds until it has earned it.

## Operator identity

Operator credentials are configured in the `ORACLE_OPERATOR_KEYS` environment
variable, a JSON array parsed and validated by `parseOperatorCredentials()` at
startup (`src/oracle/admin/operator-identity.ts`). The server never stores a
raw secret; only the SHA-256 of each key's secret part is kept in
configuration.

### Credential fields

| Field | Type | Rule |
|-------|------|------|
| `keyId` | string | 2–63 chars, `[a-z0-9-]`, must start with `[a-z0-9]`. Duplicate key ids are rejected at startup. |
| `actor` | string | 1–128 chars. Identifies the person or service account. |
| `role` | string | One of `oracle:viewer`, `oracle:operator`, `oracle:admin`. |
| `secretSha256` | string | 64 lowercase hex chars — the SHA-256 of the secret. The raw secret is never stored. |
| `expiresAt` | string (optional) | ISO-8601 timestamp. The key is rejected after this time. |
| `disabled` | boolean (optional) | If `true`, the key is rejected regardless of expiry. |

### Token format

Tokens are presented as `Authorization: Bearer <keyId>.<secret>`. The key id
selects the credential; the secret is compared in constant time against the
stored hash.

### Roles and permissions

| Role | Permissions |
|------|-------------|
| `oracle:viewer` | `feeds:read` |
| `oracle:operator` | `feeds:read`, `feeds:pause`, `bootstrap:run` |
| `oracle:admin` | `feeds:read`, `feeds:write`, `quorum:write`, `feeds:pause`, `quarantine:override`, `manual:override`, `bootstrap:run`, `audit:read` |

Viewers can inspect feed state. Operators can make reversible safety-direction
changes (pause/resume a feed, re-run a bootstrap). Only admins can alter what
the oracle believes: feed definitions, quorum policy, quarantine overrides, and
manual value overrides.

### Authentication failure reasons

Every auth failure returns a generic HTTP 401 to the caller. The specific
reason is written to the audit log only, so callers cannot probe which key ids
exist.

| Reason | Cause |
|--------|-------|
| `missing_credentials` | No `Authorization` header present. |
| `malformed_token` | Header is not in `Bearer <keyId>.<secret>` format. |
| `unknown_key` | The key id is not in the configured list. |
| `invalid_secret` | The key id is known but the secret does not match. |
| `key_disabled` | The credential has `disabled: true`. |
| `key_expired` | The credential's `expiresAt` is in the past. |

### Oracle admin API routes

The operator credentials above authenticate the oracle control plane in
`src/oracle/admin/oracle-admin.controller.ts`. Every route is under
`/api/v1/oracle/admin`, goes through `OracleOperatorGuard`
(`src/oracle/admin/oracle-operator.guard.ts`), and is written to the audit
trail under the listed action name. There are no reputation-specific admin
routes: scores are computed by `src/oracle/reputation.ts` and are not exposed
or adjustable over HTTP.

| Method | Path | Permission | Audit action | Body |
|--------|------|------------|--------------|------|
| `GET` | `/whoami` | `feeds:read` | `operator.whoami` | none |
| `GET` | `/feeds` | `feeds:read` | `feeds.list` | none |
| `GET` | `/feeds/:feedId` | `feeds:read` | `feeds.get` | none |
| `PUT` | `/feeds/:feedId` | `feeds:write` | `feeds.upsert` | Feed definition (oracle feed config format), optional `expectedRevision` |
| `DELETE` | `/feeds/:feedId?expectedRevision=<n>` | `feeds:write` | `feeds.delete` | none |
| `PUT` | `/feeds/:feedId/quorum` | `quorum:write` | `quorum.update` | `{ "minSources": int, "trustMode"?: string, "maxDeviationBps"?: int, "expectedRevision"?: int }` |
| `POST` | `/feeds/:feedId/pause` | `feeds:pause` | `feeds.pause` | `{ "reason": string }` |
| `POST` | `/feeds/:feedId/resume` | `feeds:pause` | `feeds.resume` | `{ "reason"?: string }` |
| `PUT` | `/feeds/:feedId/sources/:sourceId/quarantine` | `quarantine:override` | `quarantine.override` | `{ "action": "quarantine" \| "release", "reason": string, "expiresAt"?: ISO-8601 }` |
| `DELETE` | `/feeds/:feedId/sources/:sourceId/quarantine` | `quarantine:override` | `quarantine.clear` | none (`204`) |
| `PUT` | `/feeds/:feedId/override` | `manual:override` | `manual_override.set` | `{ "value": number, "reason": string, "expiresAt": ISO-8601 }` (at most 24 h ahead) |
| `DELETE` | `/feeds/:feedId/override` | `manual:override` | `manual_override.clear` | none (`204`) |
| `GET` | `/bootstrap?feedId=<id>` | `feeds:read` | `bootstrap.list` | none |
| `POST` | `/feeds/:feedId/sources/:sourceId/bootstrap` | `bootstrap:run` | `bootstrap.run` | `{ "force"?: boolean }` |
| `GET` | `/audit?limit=<1–1000>` | `audit:read` | `audit.list` | none |

`reason` is 3–500 characters. Bodies are strict, so unknown fields return
`400`. A stale `expectedRevision` returns `409`, and a change that fails oracle
config validation returns `422` with the validator issues.

Example: confirm which key you are using, then pause a feed.

```bash
curl "$API/api/v1/oracle/admin/whoami" \
  -H "Authorization: Bearer <keyId>.<secret>"

curl -X POST "$API/api/v1/oracle/admin/feeds/<feedId>/pause" \
  -H "Authorization: Bearer <keyId>.<secret>" \
  -H "Content-Type: application/json" \
  -d '{"reason": "INC-123: source outage"}'
```

## Inputs

Scoring is a pure function of an operator's history and a clock value `now` supplied by the caller. Nothing reads the system clock, so the same history and `now` always produce the same score.

| Input | Meaning |
|---|---|
| `observations[]` | Each report: `deviationBps` from the corroborated value, `heartbeatMet`, `observedAt`. Reports flagged `excused` (feed-side outage) are ignored. |
| `disputes[]` | Resolved disputes: `outcome` is `upheld` (operator at fault, slashed) or `rejected`. |
| `registeredAt` | Registration time, used for tenure. |

Arithmetic is integer basis points (0–10000). Weights and scores never use floating point, so decisions reproduce across runtimes.

## Components

Each component is in `[0, 10000]`.

| Component | Weight | Definition |
|---|---|---|
| Accuracy | 40% | Decayed mean of `10000 - deviationBps` (clamped at 0). |
| Availability | 25% | Decayed mean of `10000` for heartbeat met, `0` otherwise. |
| Disputes | 25% | Decayed mean of `0` for upheld, `10000` for rejected. Baseline with no history is `10000`. |
| Tenure | 10% | `min(10000, age / 90 days * 10000)`. Not decayed. |

`score = floor(Σ weight_i × component_i / 100)`, so the score is in `[0, 10000]`.

Every component is monotonic: lower deviation, more heartbeats, fewer upheld disputes, or longer tenure never lowers the score.

## Time decay

Each event's influence halves every 7 days (`HALF_LIFE_MS`). Integer weight is `10000 >> floor(age / half-life)`, which reaches 0 after 14 half-lives. Recent behavior therefore dominates.

Decayed means are smoothed toward a prior with weight `10000` (one fresh, fully weighted event):

`component = floor((PRIOR_WEIGHT × prior + Σ w_i × v_i) / (PRIOR_WEIGHT + Σ w_i))`

- The denominator is always at least `10000`, so sparse or cold-start history never divides by zero and never produces NaN.
- Accuracy and availability use prior `0`, so an operator must earn them.
- Disputes use prior `10000`, so an operator is innocent until an upheld dispute.

**Recovery after a mass outage:** heartbeats missed during a feed-side outage are marked `excused` and don't count against availability. Any genuine misses decay to zero weight within 14 half-lives (about 98 days), and fresh heartbeats restore the score as they arrive.

## Probation and eligibility

An operator is **eligible** only if both hold:

- It has at least `MIN_HISTORY_OBSERVATIONS = 30` non-excused observations.
- Its score is at least `ELIGIBILITY_THRESHOLD_BPS = 5000`.

Operators that are not eligible are on probation. `weightOperators` gives them weight `0` and does not count them toward `eligibleCount`. Nothing in `reputation.ts` makes them read-only; enforcing that is the caller's job.

## Consensus weight

Eligible operators get a weight linear in their score, mapped onto `[1000, 2000]`:

`weight = 1000 + floor((score − 5000) × 1000 / 5000)`

Ineligible operators get weight `0`.

- **Floor (1000):** every eligible operator contributes something, even at the threshold.
- **Cap (2000):** no operator can hold more than twice a floor-weight operator's weight.
- **Quorum:** `MIN_QUORUM_OPERATORS = 3`. With at least three eligible operators, one operator's share of total weight is at most `2000 / (2000 + 1000 + 1000) = 1/2`. No single operator can decide a weighted-median outcome alone.

`weightOperators` returns a `status`:

| Status | Meaning | Required action |
|---|---|---|
| `ok` | At least 3 eligible operators | Proceed with weighted consensus. |
| `insufficient` | 1–2 eligible operators | Alert. Do not finalize a payout-triggering decision on this quorum. |
| `no_eligible_operators` | Zero eligible operators | Alert loudly. A feed with no eligible operators must never fail silently. |

## Auditability

Each `ReputationScore` carries `weight`, `components`, and `asOf`. `REPUTATION_MODEL_VERSION` is exported, but the score object does not include it. The caller must persist the score and the model version with each decision. No consensus code does this yet. Once it does, a past decision can be explained from its snapshot without recomputing from current history.

## Parameters

| Constant | Value | Effect |
|---|---|---|
| `HALF_LIFE_MS` | 7 days | Decay rate of event influence |
| `TENURE_FULL_MS` | 90 days | Time to full tenure credit |
| `MIN_HISTORY_OBSERVATIONS` | 30 | Probation until this much history |
| `ELIGIBILITY_THRESHOLD_BPS` | 5000 | Minimum score for quorum |
| `MIN_CONSENSUS_WEIGHT_BPS` | 1000 | Weight floor |
| `MAX_CONSENSUS_WEIGHT_BPS` | 2000 | Weight cap |
| `MIN_QUORUM_OPERATORS` | 3 | Minimum eligible operators for `ok` |

## Related code that is not reputation

- `src/oracle/consistency/rules.ts` defines cross-feed consistency rules (for example, a liquidation spike must coincide with a price or TVL move). It has no reputation scoring. Nothing in this document maps to it.
- `src/oracle/consistency/evaluate.ts` evaluates those rules. It does not compile against `rules.ts`: it imports `rulesForCoverage` and reads fields such as `dependentCoverage` and `triggerThreshold`, none of which `rules.ts` exports or defines (it exports `rulesForFeed` and uses `dependentFeed`). Nothing imports either file. Treat it as unfinished until it is reconciled.
- `src/oracle/oracle-status.service.ts` computes a per-source `reputation` from deviation off the per-minute median. It is a different heuristic from the operator model above.

## Out of scope

- Staking or slashing mechanics (external contract).
- Persistence of `OperatorHistory` inputs and scores, the scheduled recomputation job, and the consensus layer that consumes weights. These depend on operator registry, observation, and dispute data that does not yet exist in this repository. The source-level state that does exist is in `oracle_source_health` (migration 002).
