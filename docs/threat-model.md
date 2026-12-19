# Refract Backend Transaction Lifecycle Threat Model

**Status:** Initial design-time STRIDE assessment  
**Scope:** The backend lifecycle from `POST /api/v1/policies/buy` through
wallet signing, `POST /api/v1/tx/submit`, and scheduled claim settlement by
`ClaimSettlementService`.  
**Review trigger:** Revisit when authentication, persistence, policy purchase
reconciliation, contract interfaces, or deployment topology changes.

## 1. System and security objectives

The backend builds an unsigned Soroban `buy_policy` invocation; the holder
signs it in a wallet; the backend accepts that signed transaction and submits
it to the Soroban RPC; and scheduled workers evaluate oracle readings and may
submit a relayer-signed `process_claim` transaction. The on-chain contract is
the authority for balances and transaction execution. The API also keeps
policy and settlement state in process memory.

Security objectives:

- Only the holder-authorized purchase or transaction is submitted; the
  backend must not forge user authorization.
- Contract execution, transaction confirmation, and local policy state must
  remain consistent; a pending or failed transaction must not be represented
  as active coverage or a paid claim.
- Only valid, fresh and appropriately trusted oracle data may drive automated
  payouts.
- The relayer secret and signed transaction material remain confidential and
  are not exposed through responses, logs, or unauthorised access.
- Public API and scheduler workloads must not be usable to exhaust backend,
  RPC, or relayer resources.

## 2. Data flows and trust boundaries

1. **Purchase request:** Browser/wallet -> `POST /api/v1/policies/buy` ->
   DTO validation and `PolicyService.buy()` -> Soroban RPC account lookup and
   transaction preparation -> unsigned XDR and policy details returned to
   caller. Trust boundary: untrusted HTTP client to backend. Validation is
   applied by the global Nest `ValidationPipe`; purchase policy data is
   currently stored in an in-memory map before the user signs or submits.
2. **Wallet authorization:** Caller -> wallet -> holder signature over the
   prepared XDR. Trust boundary: backend to user-controlled wallet. Signing
   must occur outside the backend; the wallet/user must verify transaction
   network, contract, method, arguments, fees, and expiration.
3. **Submission:** Caller -> `POST /api/v1/tx/submit` -> XDR parsing ->
   Soroban RPC `sendTransaction` -> confirmation polling -> response.
   Trust boundary: untrusted signed-XDR input to a public RPC relay. The
   endpoint accepts any valid signed transaction; it does not bind the
   transaction to a preceding buy request or authenticate its submitter.
4. **Oracle and scheduled claim evaluation:** External oracle APIs and mocked
   oracle implementations -> `OracleService` -> `OracleScheduler` broadcasts
   readings and `ClaimScheduler` evaluates active in-memory policies every
   minute (`@Cron(CronExpression.EVERY_MINUTE)`). Trust boundary: external
   data providers and scheduler execution to backend decision logic. Some
   live-source failures produce a non-triggering degraded reading; two coverage
   sources remain mocked. The hop-by-hop trust model is in
   [`oracle-trust-architecture.md`](./oracle-trust-architecture.md).
5. **Payout:** `ClaimService` -> `ClaimSettlementService` -> relayer key ->
   Soroban RPC -> pool contract -> confirmation polling -> local deactivation.
   Trust boundary: privileged backend relayer to public RPC and on-chain
   contract. A confirmed settlement is required before local deactivation,
   but retries, duplicate workers, and durable idempotency are not currently
   coordinated across processes.

## 3. STRIDE analysis

| STRIDE | Lifecycle threats and impact | Existing controls and gaps |
|---|---|---|
| **Spoofing** | A caller can claim a holder address in the purchase DTO or use an unrelated valid signed transaction at the generic submit endpoint. A compromised oracle provider or endpoint could impersonate a trustworthy data source and influence automated decisions. An unauthenticated caller could attempt to reach operator/admin surfaces. | Contract `require_auth` and wallet signatures protect contract-level user actions; HTTPS, origin policy, and upstream authenticity/availability are deployment responsibilities. The public purchase/submit API does not authenticate callers or verify the signer/operation against a purchase intent; CORS is not authentication. Operator/admin surfaces are protected by the guards described in [section 3.1](#31-authentication-and-rate-limiting): `OpsAuthGuard` (`src/common/guards/ops-auth.guard.ts`) and `OpsTokenGuard` (`src/common/guards/ops-token.guard.ts`). |
| **Tampering** | A malicious client can alter transaction XDR, parameters, network, or destination before signing/submitting. Tampered, stale, malformed, or manipulated oracle responses could change a trigger decision. The local policy record can differ from the on-chain policy because it is created before user authorization/submission. | DTO validation and Soroban simulation constrain purchase input and contract execution; transaction signatures prevent edits after signing. There is no submit-time binding or post-confirmation reconciliation. Implemented: oracle checks use public APIs; readings older than 1800 s are non-triggering; timeouts yield a degraded, non-triggering reading that is never published on-chain. Oracle-safety components exist but are not yet wired into the live loops: `OracleFeedControl` blocks local publication immediately on pause, `OracleRecoveryGate` holds readings after a breaker trip and requires multiple observation times before canary graduation, and breaker and pause state is persisted in `oracle_circuit_breakers` and `oracle_pause_state` (migrations 004). No on-chain pause entrypoint exists yet, so these are local controls only; see [oracle-safety-controls.md](./oracle-safety-controls.md). Not implemented: independent corroboration (every live feed is single-source), quorum, and response-shape or plausible-movement bounds. |
| **Repudiation** | A buyer or operator may dispute a purchase, signature, submission, oracle decision, or payout because evidence is not durably correlated across the complete flow. In-memory policy/history disappears on restart. | Soroban transaction hashes are returned on confirmation and some operations are logged. Operator pause and resume actions are recorded in the append-only `oracle_pause_audit` table (migration 004), covering feed controls only. Durable, tamper-evident audit records linking request, signed transaction hash, oracle observation, policy ID, and settlement result are absent. |
| **Information Disclosure** | Public policy/claim endpoints may disclose holder addresses, purchase details, or claim history. Signed XDR and verbose exception messages may expose transaction or infrastructure details if logged or returned. A leaked relayer secret enables privileged contract actions. | No secret is intentionally returned by these transaction endpoints, Helmet is enabled, and the relayer key is configuration-driven. The claim history endpoints have no authorization, response minimization, retention policy, or access control; deployment secret management and log redaction are not enforced in code. |
| **Denial of Service** | Repeated purchase requests can cause account lookups/simulation; the generic submit route can trigger RPC submission and up to roughly 30 seconds of polling per request. Public endpoints have no rate/concurrency limits. Oracle/RPC outages can stall scheduled runs; retries can accumulate load. Operator/admin endpoints could be flooded by an authenticated or unauthenticated caller. | Request DTO validation, RPC timeouts where configured, and error handling provide limited protection. Request body, transaction size/complexity, rate, concurrency, and per-caller budgets are not explicitly bounded on the public purchase/submit routes. Scheduler run overlap and distributed coordination are not guarded. Operator/admin routes are bounded by the fixed-window actor rate limiter in `src/oracle/admin/actor-rate-limiter.ts` (see [section 3.1](#31-authentication-and-rate-limiting)). |
| **Elevation of Privilege** | Compromise or misuse of `ORACLE_RELAYER_SECRET` grants the backend authority to submit privileged settlement transactions. A forged or compromised oracle result may trick the scheduler into exercising that authority. | User transactions are wallet-signed and settlement checks configuration, but relayer key scope/rotation, isolated signing, approvals, payout limits, and defense-in-depth validation are not present in this service. Contract authorization remains a critical control and must be independently reviewed. The oracle pause and circuit-breaker components (see Tampering) can halt local publication and hold payout-triggering readings after an anomaly, but they cannot stop an on-chain settlement or limit relayer key authority until the contract exposes a pause check. |

### 3.1 Authentication and rate limiting

This subsection describes the operator/admin authentication and rate-limiting
controls enforced by the code today. Each claim maps to a file under
`src/common/guards/` or `src/oracle/admin/`.

**`OpsAuthGuard` — `src/common/guards/ops-auth.guard.ts`**

- Requires `OPS_API_TOKEN` to be configured; if the variable is unset the
  guard fails closed and returns `401`.
- Reads the credential from a case-insensitive `Authorization: Bearer <token>`
  header.
- Accepts the configured admin token (`OPS_API_TOKEN`) for full ops
  capability.
- Accepts community keys listed in `COMMUNITY_API_KEYS` only on read-only
  `GET`-style paths under `/quotes`, `/coverage-types`, `/pools`,
  `/transparency`, `/treasury`, and `/oracle`.
- Hard-rejects `POST`, `PUT`, `PATCH`, and `DELETE` requests (and any path
  outside the allowlist above) with `401`, regardless of the presented
  credential.

**`OpsTokenGuard` — `src/common/guards/ops-token.guard.ts`**

- Self-contained guard that reads `OPS_API_TOKEN` directly from the
  environment.
- Fails closed when `OPS_API_TOKEN` is unset.
- Compares the presented bearer token in constant time using
  `crypto.timingSafeEqual`.

**Actor rate limiter — `src/oracle/admin/actor-rate-limiter.ts`**

- Fixed-window limiter with per-actor budgets: reads default to 120 requests
  per minute (`ORACLE_OPERATOR_READ_LIMIT_PER_MIN`) and writes default to 20
  requests per minute (`ORACLE_OPERATOR_WRITE_LIMIT_PER_MIN`).
- Per-IP failed-authentication budget defaults to 10 failures per 15 minutes
  (`ORACLE_OPERATOR_AUTH_FAILURE_LIMIT`).
- Rejected hits do not consume budget, so a caller that is already over limit
  cannot extend its own window.
- Expired windows are swept once more than 10,000 identities are tracked, so
  the limiter's memory is bounded.

## 4. Prioritized follow-up checklist

Items below are tracked follow-ups, not claims that the current implementation
already addresses them. Priorities are initial risk ratings and should be
reassessed against deployment exposure and on-chain contract controls.

- [ ] **P0 — Reconcile purchase lifecycle with chain state.** Persist a
  purchase intent as pending, bind `POST /tx/submit` to the expected holder,
  network, contract, operation and intent, and only activate a policy after
  confirmed inclusion. Persist the actual on-chain policy ID returned by the
  contract. The current code creates an in-memory UUID policy before wallet
  authorization, while its documented `process_claim` interface expects a
  contract policy ID.
- [ ] **P0 — Verify and make settlement safe/idempotent.** Confirm the
  deployed `process_claim` signature and policy-ID type against contract
  source/ABI; correct the invocation; add durable claim states, uniqueness,
  retry/backoff, and single-worker/distributed locking so multiple instances
  cannot pay the same claim. Never treat a submission as payout until the
  contract confirms it.
- [ ] **P1 — Protect privileged relayer authority.** Move signing to a
  restricted secret manager or isolated signer, limit key permissions and
  funded balance, rotate/revoke credentials, audit signing, and add
  configurable per-claim and aggregate payout bounds.
- [ ] **P1 — Authenticate and constrain transaction submission.** Require
  caller authorization or a purchase-intent capability; decode and validate
  allowed network, source, contract, operation, time bounds and size before
  relay. Apply request-size limits, rate limits, concurrency limits, and
  bounded confirmation work. (Operator/admin routes already have the guards
  and actor rate limiter described in [section 3.1](#31-authentication-and-rate-limiting);
  the public purchase/submit routes do not.)
- [ ] **P1 — Harden oracle decision inputs.** Validate schema, numeric range,
  timestamp/freshness, source identity and plausible movement; add independent
  corroboration or an operator pause for payout-triggering values. Replace
  mocked trigger sources before offering those coverages as live. Enforced at
  startup by `src/common/coverage-source-guard.ts`: an enabled coverage type
  backed by a mocked source, or below its declared minimum trust mode, aborts
  boot. `ALLOW_MOCKED_COVERAGE_SOURCES=true` waives this outside mainnet only.
  Secondary price (Kraken) and TVL (Token Terminal) providers are documented in
  [`oracle-sources.md`](./oracle-sources.md).
  - *Trust-mode status (per coverage, `ORACLE_TRUST_MODE_<COVERAGE>`):*
    - `single_source` (default): satisfied only by the existing pause
      fallback; no independent corroboration.
    - `corroborated`: config validated at startup and enforced in
      `ClaimService` (fail closed). Not yet satisfiable: there is one reader
      per coverage, so no payout can occur until multi-source readers exist.
    - `decentralized`: config requires registered provider identities at
      startup and enforces quorum (fail closed). Not satisfiable yet: no
      third-party submission path exists.
  *Baseline (issue #206):* `src/oracle/independence-graph.ts` clusters sources
  that share an operator, upstream origin, or hosting ASN, and corroborates
  by independent cluster rather than by source count. It also flags identical
  payloads and near-simultaneous observations. Admin cluster declarations are
  recorded in `source_cluster_overrides`. Still open: the admin route, wiring
  into the live scheduler, and external verification of operator ownership.
  Operator pause is available: `POST /api/v1/oracle/pause` and
  `POST /api/v1/oracle/resume` (per coverage type or `global`), with
  `GET /api/v1/oracle/status`. Every change is recorded in the append-only
  `oracle_pause_audit` table. Corroboration and mocked-source replacement remain open.
  *Partially mitigated:* freshness (1800 s staleness limit in `ClaimService`),
  fail-safe degraded readings that are never published, and a single evidence
  write per reading to `oracle_events`. *Remaining:* schema, numeric range,
  source identity, and plausible-movement validation; independent corroboration
  and quorum (PLANNED); an operator pause or circuit breaker for
  payout-triggering values (PLANNED; the manual pause is documented in the
  runbooks). `LiquidationShield` and `FlightDelay` remain mocked and must not be
  offered as live. See [`oracle-trust-architecture.md`](./oracle-trust-architecture.md)
  and [`runbooks/oracle-incidents.md`](./runbooks/oracle-incidents.md).
  See
  [section 6](#6-attack-cost-model-and-quorum-sizing) for the quantitative
  model that sizes corroboration thresholds and operator bonds.
- [ ] **P1 — Make lifecycle evidence durable.** *Partially mitigated:*
  `oracle_events`, `claims`, and `relayer_transaction_audit` exist, but oracle
  writes are best-effort and partitions are dropped after the retention window,
  so the ledger is not tamper-evident or permanent. Store purchase intent,
  transaction hash/status, oracle source/value/time, trigger decision,
  settlement hash/status, and administrative actions in durable append-only
  audit records with retention and alerting.
- [ ] **P2 — Minimize and control personal/transaction data exposure.** Define
  authorization and response policy for holder and claim-history endpoints;
  redact sensitive request/response fields and upstream error details from
  logs; document retention and deletion expectations.
- [ ] **P2 — Add operational resilience controls.** Prevent scheduler
  overlap, coordinate scheduled work across replicas, bound per-cycle work,
  use circuit breakers/backoff for dependencies, and alert on stale oracle
  inputs, settlement failures, and backlog age. Extend the fixed-window actor
  rate limiter (`src/oracle/admin/actor-rate-limiter.ts`) beyond the
  operator/admin surface to the public purchase and submit routes.

## 4A. Degraded-mode policy (fail-closed, issue #195)

Policy of record for payout-triggering feeds. Implemented as the per-feed state
machine in `src/oracle/degraded-mode.ts` (declarative thresholds in
`DEGRADED_MODE_POLICY`) and persisted in `oracle_feed_state` with blocked-claim
reason codes in `claims.block_reason` (`src/db/migrations/004_degraded_mode.sql`).

**Current implementation status:** the corroboration layer itself is not yet in
this snapshot — `oracle.service.ts`, `oracle-publisher.service.ts` and
`claim-settlement.service.ts` are empty and single-source readings still drive
`ClaimService`. The matrix below is the required behaviour once corroboration
lands. Until the publisher and claim processor consult `isPayoutAllowed`, the
checklist items in section 4 remain open.

States: `healthy` (publish and settle allowed) → `degraded` (on the first failed
evaluation; the claim is recorded as blocked) → `paused` (after
`pauseAfterFailures` consecutive failures; leaves only by operator resume).
A clean evaluation returns a `degraded` feed to `healthy`.

Decision matrix. Every cell is the same action because a degraded feed must
never fall back to a single reading. Coverage types are the catalog names in
`src/common/coverage-catalog.ts`.

| Condition | StablecoinDepeg | MarketCrash | LiquidationShield | SmartContractRisk | FlightDelay |
|---|---|---|---|---|---|
| Quorum shortfall (`quorum_shortfall`) | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` |
| Zero fresh sources (`no_fresh_sources`) | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` |
| All sources divergent (`sources_divergent`) | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` |
| Consensus engine unavailable (`consensus_unavailable`) | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` | No publish; claim → `blocked_degraded` |

Rules that apply to every cell:

- **Fail-closed default.** No single-source fallback. A degraded publish would
  need an explicit, clearly labelled config flag, which is not added here.
- **Partial staleness is not degradation.** If some sources are stale but quorum
  is still met, the feed stays `healthy`.
- **Blocked is not "not triggered".** A blocked claim keeps its trigger evidence
  and reason code, and it is re-evaluated when the feed returns to `healthy`.
- **Already-settled claims are never reverted.** Entering degraded mode does not
  touch a claim that was correctly corroborated and settled earlier.
- **Idempotent evaluation.** Re-applying the same observation to the resulting
  state changes nothing, so repeated scheduler runs do not re-write state.
- **Operator visibility.** Feed state and reason are exposed through logs and
  status surfaces per coverage type; `paused` requires an explicit operator
  resume.

## 5. Dead-man's-switch runbook (issue #290)

Every alert described above is produced by the same process whose failure is
the most likely disaster. To make silence detectable, the oracle pipeline
emits a heartbeat to an external dead-man's-switch endpoint, and a local
watchdog verifies that metrics scrapes and alert deliveries are still fresh.

### 5.1 Heartbeat contract

- **Cadence:** one heartbeat per completed poll cycle, sent only after a
  successful poll *and* a successful DB write. The heartbeat is driven by the
  completed-work signal, not a standalone timer, so a wedged loop that never
  finishes a cycle stops heartbeating by construction.
- **Expected interval:** `HEARTBEAT_INTERVAL_MS` (default 60s). The external
  monitor must be configured with a grace period of at least
  `HEARTBEAT_GRACE_PERIOD_MS` (default 3× the interval) before paging.
- **Payload:** feed coverage counts and the last successful publish
  timestamp, so a stalled-but-alive pipeline is detectable remotely. The
  payload must never contain secrets (no relayer keys, no signed XDR).
- **Transient failures:** a single failed delivery to the receiver must not
  page; the monitor requires `HEARTBEAT_MISS_THRESHOLD` (default 3)
  consecutive misses.
- **Disabling:** set `HEARTBEAT_ENABLED=false` for local dev; the watchdog
  and external monitor are then expected to be disabled too.

### 5.2 Local watchdog

The watchdog checks metrics-scrape freshness and alert-delivery success and
raises a high-severity alert when either lapses beyond its threshold. It is
unit-tested against the staleness thresholds; thresholds are configuration,
not hard-coded.

### 5.3 Runbook: "heartbeat missing"

1. Confirm the external monitor is configured with the documented cadence and
   grace period, and that `HEARTBEAT_ENABLED` is not accidentally `false`.
2. Check whether the process is alive (`src/index.ts`), whether the scheduler
   is running, and whether the DB is reachable. A live process with no
   heartbeat means cycles are not completing.
3. Inspect the last heartbeat payload's coverage counts and last publish
   timestamp to distinguish a stalled pipeline from a dead one.
4. Check the local watchdog's metrics-scrape and alert-delivery freshness
   signals; a broken alerting integration can also produce silence.
5. If the pipeline is wedged, restart it and confirm heartbeats resume before
   closing the incident. Record the outage window and any missed cycles.

## 6. Attack-cost model and quorum sizing

Corroboration and "decentralized" are only meaningful if they translate into a
number: what does it cost an attacker to move this feed, and is that number
large relative to the maximum payout the feed can trigger? This section
documents the analytical model implemented in `scripts/attack-cost-model.ts`
(pure function library) and `scripts/attack-cost.ts` (operator CLI). The model
is versioned (`MODEL_VERSION`) alongside the quorum policy it validates; any
change to the formulas below must bump the version and update this section.

### 6.1 Inputs

A feed definition supplies:

- `sources[]`: each source has an `id`, a `bond` (the capital the source must
  post, in stroops, as a bigint), and an optional `independence` weight in
  `[0, 1]` relative to the other sources. **Unknown independence is treated as
  fully dependent (`0`)**, i.e. the worst case: a source with no declared
  independence contributes no diversity and cannot be counted on to resist
  collusion.
- `quorum`: the number of source confirmations required to trigger a payout
  (`threshold`), and the total number of sources consulted (`total`).
- `operatorKeys`: the number of distinct relayer/operator keys that can submit
  a settlement, and the `bond` each operator posts.
- `maxExposure`: the maximum payout the feed can trigger (dynamic feeds
  recompute this from pool TVL before validation).

A quorum policy supplies `safetyFactor` (default `10`): the modeled attack cost
must exceed the exposure by at least this multiple.

All arithmetic uses `bigint` for bonds and costs and integer basis points for
independence weights, so large values cannot overflow and no floating-point
rounding enters the security decision.

### 6.2 Cost formulas

1. **Source-bribery cost.** To bribe the cheapest `threshold` sources to
   confirm a false reading, the attacker must outbid their bonds. With
   independence weights `w_i`, the effective cost of bribing source `i` is
   `bond_i * (1 + w_i)` (a more independent source is harder to bribe because
   it must also be induced to break with its independent peers). The bribery
   cost is the sum of the `threshold` smallest effective costs.
2. **Collusion-threshold cost.** The residual risk after corroboration is that
   `threshold` sources collude. The model computes the cheapest colluding set
   of size `threshold` under the same effective-cost ordering and reports it
   separately, so operators can see the marginal cost of raising `threshold`
   by one. Sources with unknown independence are grouped as fully dependent, so
   collusion among them is priced at their bare bonds.
3. **Key-compromise cost.** To compromise `k` operator keys the attacker must
   defeat `k` bonds plus the operational cost of key compromise; the model
   reports `k * operatorBond` for `k = 1..operatorKeys` and the minimum `k`
   needed to reach the settlement threshold. The overall attack cost is
   `min(bribery, collusion, keyCompromise)` — the cheapest path an attacker
   would take.

### 6.3 Derived minimum bond and maximum supported exposure

Given a target `maxExposure` and `safetyFactor`, the model derives the minimum
per-source bond such that `attackCost >= maxExposure * safetyFactor`, and the
maximum exposure a feed can support for its current bonds:
`maxSupportedExposure = attackCost / safetyFactor`. Zero-bond configurations
yield zero attack cost and therefore support zero exposure; they are reported
explicitly rather than silently accepted.

### 6.4 Published reference scenario

The regression fixture `scripts/__fixtures__/attack-cost-reference.json`
encodes the following hand-computed scenario and is asserted by the unit tests:

- 5 sources, each bond `1_000_000` stroops; independence weights
  `[1.0, 0.8, 0.5, 0.0, 0.0]` (the last two unknown -> fully dependent).
- Quorum `threshold = 3` of `total = 5`.
- 3 operator keys, each bond `2_000_000` stroops; settlement threshold 2 keys.
- `safetyFactor = 10`.

Hand computation (effective bribery cost `bond * (1 + w)` in stroops):

| source | bond | w | effective cost |
|---|---|---|---|
| s1 | 1,000,000 | 1.0 | 2,000,000 |
| s2 | 1,000,000 | 0.8 | 1,800,000 |
| s3 | 1,000,000 | 0.5 | 1,500,000 |
| s4 | 1,000,000 | 0.0 | 1,000,000 |
| s5 | 1,000,000 | 0.0 | 1,000,000 |

- Bribery cost (3 cheapest): `1,000,000 + 1,000,000 + 1,500,000 = 3,500,000`.
- Collusion cost (3 cheapest, bare bonds for dependent sources):
  `1,000,000 + 1,000,000 + 1,500,000 = 3,500,000`.
- Key-compromise cost (2 keys): `2 * 2,000,000 = 4,000,000`.
- **Attack cost = min(3,500,000; 3,500,000; 4,000,000) = 3,500,000 stroops.**
- **Max supported exposure at safety factor 10 = 3,500,000 / 10 = 350,000
  stroops.**

Reproduce with:

```
npx ts-node scripts/attack-cost.ts \
  --feed scripts/__fixtures__/attack-cost-reference.json \
  --safety-factor 10
```

The CLI prints the attack cost, the maximum supported exposure, and the implied
minimum bond for a requested exposure, all as exact integers.

### 6.5 Startup validation rule

Configuration validation (`validateFeedSecurity`) runs at startup for every
payout-triggering feed. It refuses to start when
`maxExposure * safetyFactor > attackCost`, i.e. when the exposure the feed can
trigger exceeds the modeled attack cost by the configured safety factor. The
error names the feed, the modeled attack cost, the exposure, and the safety
factor so an operator can either raise bonds/quorum or lower exposure. Feeds
whose exposure is dynamic are re-validated whenever pool TVL changes the
exposure; a feed that cannot be priced (unknown sources, zero bonds) fails
closed. The validation test suite includes a case proving startup fails when
exposure exceeds the modeled bound.

## 7. Assumptions and limitations

- This assessment covers the backend code paths named above, not frontend
  wallet UX, contract implementation, RPC-provider internals, cloud IAM,
  network policy, or production secret management. Operator/admin
  authentication and rate limiting are described in
  [section 3.1](#31-authentication-and-rate-limiting) and are enforced by
  `src/common/guards/ops-auth.guard.ts`,
  `src/common/guards/ops-token.guard.ts`, and
  `src/oracle/admin/actor-rate-limiter.ts`.
- Contract authorization and invariants are assumed to exist but are not
  independently verified here. The settlement service source explicitly
  documents an unresolved contract argument/signature mismatch; do not deploy
  automated settlement as production-ready until the P0 verification item is
  closed.
- This document is a threat-model baseline, not a penetration test or proof
  that all vulnerabilities have been found. Track completion and residual
  risk for each checklist item during implementation and review.
## 6. Operational runbooks and evidence-integrity procedures

The controls below support the P1 evidence and resilience items. They are
operational procedures, not substitutes for the code-level controls above.

### 6.1 Recovery objectives (RPO/RTO)

The oracle PostgreSQL store holds two classes of data with different recovery
requirements:

| Data class | Examples | RPO | RTO |
|---|---|---|---|
| **Evidence and decision data** | Per-source readings, consensus decisions, evidence ledger records, payout linkage, methodology versions, incident timelines | **Lossless to the last committed decision** (RPO = 0 for committed transactions) | Restore and verify within the drill's measured target (tracked per drill run) |
| **Cache-like data** | Rendered postmortem documents, trust-status projections, derived aggregates, in-memory scheduler state | May be regenerated from evidence; loss acceptable | Rebuilt on demand after restore |

A backup older than the evidence RPO target must cause the restore drill to
**fail closed** rather than report success. The drill emits measured restore
duration and data-loss window so drift against these targets is visible.

### 6.2 Restore drill

The restore drill is an idempotent, container-friendly script under
`scripts/` (restore-and-verify entrypoint) driven entirely by environment
variables for the source backup/dump and the target ephemeral instance. It:

1. Provisions an ephemeral PostgreSQL instance (see the drill service in
   `docker-compose.yml`) — never production.
2. Applies `src/db/migrations/` (and/or `src/db/schema.sql`) from scratch.
3. Restores the supplied backup or logical dump.
4. Runs integrity verification: row counts per feed/decision table within
   tolerance, gap-free evidence sequence/chain verification, and a
   referential check that every settled claim has a decision and evidence
   record.
5. Tears everything down and emits a pass/fail signal plus measured restore
   duration and data-loss window.

The drill runs on a **weekly schedule in CI/staging** and records its outcome
in an operator-visible place (metrics endpoint or a small report artifact).
Credentials are injected via environment/secret stores, never checked in.
Backups taken mid-run (partial partitions, in-flight decisions) must still
verify consistently; deliberately truncated or stale backups must fail with a
clear diagnostic.

### 6.3 Applying the partitioning migration to an existing deployment

The readings and evidence tables are converted to time-based range
partitions by a numbered migration under `src/db/migrations/`. The migration
takes bounded locks and is safe to re-run:

1. Create the new partitioned table alongside the existing table.
2. Backfill existing rows in batches (bounded batch size, resumable).
3. Swap table names once backfill and verification complete.
4. Create the covering indexes for the hot query shapes (consensus window per
   `(feed, source, observed_at)`, evidence lookup by decision/payout id,
   trust-status by feed) and pre-create future partitions.

Apply it during a maintenance window with the ingestion write path paused or
draining; verify row counts and index presence before resuming. Partition
maintenance pre-creates future partitions from the scheduler and alerts if
the next partition is missing.

### 6.4 Query-budget policy for readings/evidence tables

Every repository query against the partitioned readings and evidence tables
**must bound the timestamp range**. Queries that omit the timestamp predicate
must fail loudly rather than scan all partitions. Review checklist for new
queries:

- [ ] Includes an explicit `observed_at`/decision timestamp range predicate.
- [ ] Targets the expected partition(s) and index (verified with
      `EXPLAIN (ANALYZE, BUFFERS)`).
- [ ] Does not scan full history for hot-path or audit queries.
- [ ] Unique constraints include the partition key.
- [ ] Covered by a slow-query budget test that fails CI on unbounded scans.

### 6.5 Incident and postmortem workflow

Circuit-breaker trips, quorum failures, freshness breaches, operator pauses,
and backfill/replay events open an incident automatically (or manually by an
operator). Events are appended to the incident as they happen; the markdown
postmortem is rendered on demand from stored events, deterministically, with
human-authored analysis fields left blank. Incidents must not leak secrets or
unredacted provider payloads. A rolling window of many small breaker trips is
grouped rather than producing dozens of incidents. The incident list and
rendered postmortem are exposed through the operator/admin surface and stored
with a stable id.

### 6.6 Limitations of the attack-cost model

- The attack-cost model in section 6 is an analytical estimate, not a market
  observation. It assumes an attacker must outbid posted bonds and does not
  price operator capital, liquidity, or the staking/slashing mechanics
  themselves (tracked separately). Independence weights are operator-declared
  inputs; unknown independence is conservatively treated as fully dependent.

