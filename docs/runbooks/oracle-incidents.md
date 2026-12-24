# Oracle Incident Runbooks

**Read first:** [Oracle trust architecture](../oracle-trust-architecture.md).
These runbooks reference its hops (H1–H8) and its operator-authority table.

**Status:** Commands match the route signatures and config names in this
commit. They have **not** been dry-run against the Docker Compose stack, and
several of the endpoints they call are **not working in this snapshot**: the
`/api/v1/ops/claims/*` backing methods and the `/api/v1/claims/dead-letter`
route are absent (see the architecture doc, §2.1). Treat those steps as the
intended procedure until the dry run in §0.4 passes.

## 0. Ground rules

### 0.1 Setup

```bash
export API=http://localhost:4001
export ADMIN_API_KEY=...        # from your secret manager, never paste into chat
export OPS_API_KEY=...          # scoped ops key; header name per src/auth (see §0.3)
```

Do not put secret values in shell history or tickets. Read them from the
secret manager or a `.env` file that is not committed.

### 0.2 Irreversible and two-person actions

| Action | Irreversible? | Two-person review? |
|---|---|---|
| `POST /api/v1/ops/claims/:policyId/settle?confirm=true` | **Yes** — on-chain payout | **Yes** |
| `POST /api/v1/ops/claims/scan` without `dryRun=true` | **Yes** — settles every triggered policy | **Yes** |
| Relayer key rotation (`ORACLE_RELAYER_SECRET_ID`) | No, but affects signing authority | **Yes** |
| Changing `REFRACT_ORACLE_CONTRACT_ID`, pool contract IDs, or thresholds | No, but changes what is trusted | **Yes** |
| `docker compose down -v` | **Yes** — deletes Postgres and Redis volumes | Yes, outside local dev |
| Dropping `oracle_events` partitions | **Yes** — evidence loss | **Yes** |

Two-person review is a process requirement today; the code does not enforce
it (see the architecture doc §6).

### 0.3 Auth header

`ops-claim.controller.ts` uses `AuthGuard` and `ScopesGuard`, but
`src/auth/` is absent from this snapshot, so the header is unconfirmed. The
commands below use `X-API-Key` for `$OPS_API_KEY`. Confirm the header in
`src/auth/auth.guard.ts` before use. Admin-only routes use
`X-API-Key: $ADMIN_API_KEY` (`src/common/admin-auth.ts`).

### 0.4 Dry run before first live use

Before trusting any section below in production, run it against the local
stack:

```bash
docker compose up --build -d
curl -s "$API/health"
```

Record the output in the change ticket. Then confirm the sections end-to-end
on the stack. Skipping this is a deviation from policy.

### 0.5 Read-only triage first

Every runbook starts with read-only commands. Do not run a settlement or a
non-dry-run scan to "see what happens".

### 0.6 Alert and metric sources of truth

The code is authoritative; if this page disagrees with it, trust the code and
fix this page.

- **Alerts:** every alert goes through `AlertingService.emit()`
  (`src/alerting/alerting.service.ts`), which logs `[severity] title: message`.
  It holds no thresholds of its own. Each caller decides when to emit.
- **Metrics:** names and labels are defined in `src/metrics/metrics.service.ts`.
- **Routing:** the deduplication, re-notify, and escalation delays are
  `DEFAULT_ROUTING_CONFIG` in `src/alerting/alerting.service.ts`. The `ALERT_*`
  variables in `.env.example` are not read by the code in this snapshot.

| Signal | Where the threshold is set |
|---|---|
| `Oracle feed stale` alert | `ORACLE_STALENESS_THRESHOLD_SECONDS` and `ORACLE_ALERT_CONSECUTIVE_BREACHES`, read in `src/oracle/oracle-feed.monitor.ts` (**not wired**, see below) |
| `Oracle feed divergent` alert | `ORACLE_DISPERSION_THRESHOLD` and `ORACLE_ALERT_CONSECUTIVE_BREACHES`, same file (**not wired**) |
| `Relayer balance warning` / `critical` / `exhausted` alerts, `refract_relayer_alert_tier` | `RELAYER_BALANCE_*` and `RELAYER_RUNWAY_*`, read in `src/stellar/relayer-monitor/relayer-monitor.config.ts` |
| Dead-letter backlog warning in the health detail, `refract_oracle_dead_letter_queue_depth` | `ORACLE_DEAD_LETTER_WARN_THRESHOLD`, read in `src/config/configuration.ts` |
| Claim evaluation `Oracle data stale` | Hard-coded: `STALENESS_LIMIT_SECONDS` (1800 s) in `src/claim/claim.service.ts` |

`OracleFeedMonitor` is not registered in any Nest module in this snapshot, so
the two feed alerts do not fire. Do not wait for them; use the triggers in each
section. See the [alert runbook](../oracle-alert-runbook.md) for each alert.

---

## 1. Feed is stale

**Trigger:** Any of these:

- `refract_oracle_ticks_total{outcome="provider_error"}` is rising: the refresh
  threw, or every reading came back degraded.
- `refract_scheduler_runs_total{scheduler="oracle",outcome="failure"}` is rising
  and the scheduler logs `Oracle refresh failed (consecutive failures: N)`.
- Claim evaluation returns the reason `Oracle data stale (...s old)` (the limit
  is hard-coded at 1800 s, `STALENESS_LIMIT_SECONDS` in
  `src/claim/claim.service.ts`).

**Steps:**

1. Check the last recorded reading per coverage:

   ```bash
   psql "$DATABASE_URL" -c "SELECT coverage_type, MAX(recorded_at) AS last_seen FROM oracle_events GROUP BY coverage_type ORDER BY last_seen;"
   ```

2. Check failure counters:

   ```bash
   curl -s "$API/metrics" | grep -E 'refract_oracle_ticks_total|refract_scheduler_runs_total\{.*scheduler="oracle"'
   ```

   `refract_oracle_checks_total` only counts adapter egress requests here
   (`coverage_type="egress:..."`), so it does not show per-coverage failures.

3. Check upstream reachability (only the provider for the stale feed):

   ```bash
   curl -sS -m 10 "$COINGECKO_BASE_URL/ping"
   curl -sS -m 10 "$STELLAR_HORIZON_URL/" -o /dev/null -w "%{http_code}\n"
   curl -sS -m 10 "$DEFILLAMA_BASE_URL/protocol/$DEFILLAMA_PROTOCOL_SLUG" -o /dev/null -w "%{http_code}\n"
   ```

4. Decide:
   - **Provider down or rate-limited:** wait and re-check. Do not hand-write
     readings into `oracle_events` or the chain.
   - **Timeouts only:** consider raising `ORACLE_HTTP_TIMEOUT_MS` (default
     set in `src/config/configuration.ts`), and restart. Treat as a
     two-person change.
   - **Backend error (logs show exceptions in the refresh path):** capture the
     stack trace and escalate to the backend owner.

5. Recovery check: `last_seen` advances on the next query.

**Effect on payouts:** a stale or degraded reading is non-triggering, so
policies are not paid on silence. This is the intended fail-safe.

---

## 2. Sources diverge beyond tolerance

**Important:** no divergence alert fires in this snapshot. `OracleFeedMonitor`
defines an `Oracle feed divergent` alert (threshold:
`ORACLE_DISPERSION_THRESHOLD`), but it is not wired (§0.6), and no dispersion
metric is exported. Divergence is found by an operator comparing values, or by
noticing an unexpected trigger.

**Trigger:** an operator notices a live value that disagrees with an
independent fetch of the same provider or another source, or a trigger that
does not match market data.

**Steps:**

1. Capture the recorded values for the window:

   ```bash
   psql "$DATABASE_URL" -c "SELECT coverage_type, value, source, severity, recorded_at FROM oracle_events WHERE recorded_at > now() - interval '2 hours' ORDER BY recorded_at DESC;" > /tmp/oracle-window.txt
   ```

2. Fetch the same value independently and record the time:

   ```bash
   curl -sS "$COINGECKO_BASE_URL/simple/price?ids=usd-coin,stellar&vs_currencies=usd"
   ```

3. Compare. If the difference is within what the provider's own timestamps
   allow, record it and monitor. If it is outside tolerance, go to §4.

4. Do **not** force a payout or publish a corrected value. Any settlement
   requires §5's two-person review.

---

## 3. Automatic circuit breaker trips (fail-safe and dead-letter)

**Important:** there is **no** automatic circuit breaker in code. The
behaviour operators see as "tripped" is one of these existing fail-safes:

- degraded readings (`OracleService.degraded()`) are non-triggering and never
  published;
- a claim whose settlement fails three times is moved to the dead-letter list
  and stops retrying automatically (hard-coded in `src/claim/claim.service.ts`);
- `ReconciliationService` logs `RECONCILIATION [stuck-settlement]` once a policy
  reaches `MAX_SETTLEMENT_RETRIES` recorded failures (hard-coded at 12 in
  `src/claim/reconciliation.service.ts`). The dead-letter step above stops
  retries at three, so do not rely on this log line as the first signal.

A general circuit breaker is **PLANNED**.

**Steps:**

1. List dead-lettered claims (in-memory; cleared on restart). **Not present in
   this snapshot:** `claim.controller.ts` is empty, so this route is documented
   in the README but not implemented here.

   ```bash
   curl -s "$API/api/v1/claims/dead-letter" | jq .
   ```

2. Check the recent scan history:

   ```bash
   curl -s -H "X-API-Key: $OPS_API_KEY" "$API/api/v1/ops/claims/scan-history?limit=20" | jq .
   ```

3. Check the relayer audit trail for the failing policy:

   ```bash
   psql "$DATABASE_URL" -c "SELECT * FROM relayer_transaction_audit ORDER BY 1 DESC LIMIT 20;"
   ```

4. Find the root cause before retrying. Common causes are the relayer key or
   balance, the pool contract, or RPC health. For the balance, check
   `refract_relayer_alert_tier` (0=ok, 1=warning, 2=critical, 3=exhausted) and
   the `Relayer balance ...` alerts; §0.6 says where their thresholds are set.
   Check `GET /health` and the Soroban RPC URL.

5. Retry only after the cause is fixed. A dry run is safe:

   ```bash
   curl -s -X POST -H "X-API-Key: $OPS_API_KEY" "$API/api/v1/ops/claims/scan?dryRun=true" | jq .
   ```

   A non-dry-run scan is an **irreversible** payout run. Requires §0.2 review.

---

## 4. Suspected compromised or colluding source

**Assume** a value is wrong until shown otherwise. The system has no
corroboration, so one bad source can trigger payouts for every matching active
policy.

**Steps (in order):**

1. **Stop further payouts and publishing first.** Remove the relayer
   configuration (`ORACLE_RELAYER_SECRET_ID` / `ORACLE_RELAYER_SECRET`) and
   restart the backend replicas. This stops both on-chain publishing and
   settlement, because both need the relayer. This is a blunt, manual pause;
   see §5. Record the time.

2. **Preserve evidence** before anything rotates or expires:

   ```bash
   psql "$DATABASE_URL" -c "\copy (SELECT * FROM oracle_events WHERE recorded_at > now() - interval '24 hours') TO '/tmp/oracle-evidence.csv' CSV HEADER"
   psql "$DATABASE_URL" -c "\copy (SELECT * FROM relayer_transaction_audit WHERE created_at > now() - interval '24 hours') TO '/tmp/relayer-evidence.csv' CSV HEADER"
   curl -s "$API/metrics" > /tmp/metrics-snapshot.txt
   ```

   The `\copy` column names above are not confirmed by the schema fragment in
   this snapshot. `relayer_transaction_audit.created_at` in particular must be
   checked. Adjust the column names to the migrations before running.

   Also collect the `security_audit` and error log lines for the window from
   your log aggregator.

3. **Quantify exposure:** list active policies affected by the suspect coverage.
   A dry run shows what would trigger without paying:

   ```bash
   curl -s -X POST -H "X-API-Key: $OPS_API_KEY" "$API/api/v1/ops/claims/scan?dryRun=true" | jq .
   ```

4. **Verify the source independently** (§2 step 2) and, if the provider is
   the suspect, contact the provider's security channel.

5. **Rotate credentials** for any provider key or the relayer if compromise is
   plausible. Relayer rotation is a two-person change; see the README's rolling
   rotation guidance.

6. **Report.** For a vulnerability in Refract itself, use the structured
   intake in [`SECURITY.md`](../../SECURITY.md). Do not open a public issue.

7. **Resume** only after the source is restored or replaced and §5 is complete.
   Any already-confirmed payouts are not reversible from this service; the
   contracts team must assess recovery.

---

## 5. Restore normal operation after a pause

> **Pause controls are now implemented.** Use the API documented in
> [Oracle safety controls — Pause controls](../oracle-safety-controls.md#pause-controls)
> as the first step. The manual relayer-removal procedure below is a fallback
> for a full infrastructure-level stop only.

**Pausing (manual):**

1. Remove `ORACLE_RELAYER_SECRET_ID` (and `ORACLE_RELAYER_SECRET` if set).
2. Restart the backend replicas.
3. Confirm no relayer is configured:

   ```bash
   curl -s "$API/health"
   ```

   `ClaimService.getStats()` reports `settlementConfigured`. Check it on the
   claim stats endpoint if exposed in your deployment. Do not assume the
   pause took effect until you have checked the logs for the relayer
   configuration on startup.

**Restoring:**

1. Confirm the cause is fixed and recorded in the ticket. Two-person sign-off
   is required.
2. Re-add `ORACLE_RELAYER_SECRET_ID` (the key is loaded at runtime from AWS
   Secrets Manager). Restart the replicas, one at a time.
3. Check startup. The pool contract spec check runs at startup and fails fast
   on an interface mismatch. Do not bypass it.

   ```bash
   curl -s "$API/health"
   curl -s "$API/metrics" | grep -E "refract_oracle_ticks_total|refract_scheduler_runs_total"
   ```

4. Run a dry-run scan and review the output before any real run:

   ```bash
   curl -s -X POST -H "X-API-Key: $OPS_API_KEY" "$API/api/v1/ops/claims/scan?dryRun=true" | jq .
   ```

5. Check that `oracle_events.recorded_at` is advancing (§1 step 1).
6. Review `GET /api/v1/claims/dead-letter` and the reconciliation logs for
   drift accumulated during the pause. Reconciliation does not auto-correct;
   each item needs an owner.

**Do not** run a non-dry-run scan on the first restart. Wait for the dry run
to be reviewed and approved (§0.2).

---

## 6. Known limits of these runbooks

- Several commands depend on files absent from this snapshot (see the
  architecture doc, §2.1). They must be validated on a complete tree.
- The `/api/v1/ops/claims/*` routes call `ClaimService` methods that are not
  in this snapshot. Dry runs and force settle cannot be confirmed here.
- Column names for `relayer_transaction_audit` and `claims` are not in the
  schema fragment here; check the migrations before running SQL.
- There is no wired circuit breaker, staleness or divergence alert (§0.6), or
  evidence hash chain. These are the first items to build when this document
  is next reviewed.
