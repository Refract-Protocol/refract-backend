# Oracle reading provenance

Each oracle reading the relayer publishes carries a packed `u128` next to the
value, so contracts and auditors can tell how well-supported the value is
without leaving the ledger:

```
update_reading(coverage_type: u32, value: i128, provenance: u128)
```

The backend side lives in `src/oracle/oracle-encoding.ts`
(`packProvenance`, `unpackProvenance`, `provenanceFromDecision`,
`buildUpdateReadingArgs`). The contract must accept the third argument
before the relayer switches to it.

## Provenance bitmask layout

Most significant bits first:

| bits     | width | field                                     |
|----------|-------|-------------------------------------------|
| 127..124 | 4     | layout version (currently `1`)            |
| 123..120 | 4     | trust tier                                |
| 119..112 | 8     | agreeing source count                     |
| 111..104 | 8     | reserved, always `0`                      |
| 103..64  | 40    | source timestamp, Unix seconds            |
| 63..0    | 64    | consensus decision id                     |

A provenance of `0` (version 0) means "no provenance" and is never produced.

### Trust tiers

| value | tier           | meaning                                                         |
|-------|----------------|-----------------------------------------------------------------|
| 0     | `Unverified`   | no consensus — never published                                  |
| 1     | `SingleSource` | exactly one source agreed (only if policy allows one source)    |
| 2     | `Corroborated` | two or more sources agreed and the weighted quorum was met      |
| 3     | `Unanimous`    | three or more sources, all fresh, valid and in agreement        |

The encoder rejects inconsistent combinations (e.g. `Corroborated` with one
source), so consumers can rely on `tier >= 2` meaning "at least two sources".

### Source timestamp

The earliest observation time among the agreeing sources, floored to whole
seconds. Using the earliest one means the value never looks fresher than its
oldest supporting input.

### Decision id

The first 64 bits of a SHA-256 over the round's sorted inputs, the consensus
policy, the outcome and the evaluation time (`computeDecisionId` in
`src/oracle/consensus/consensus.ts`). Re-running consensus over the logged
inputs reproduces the id, which ties an on-chain value back to the exact
observations behind it.

## Attestation verification

A provider submission may carry a hardware (TEE) attestation: a quote from
an AWS Nitro Enclave (`aws-nitro`) or Intel SGX (`sgx`) bound to the reading.
`verifyAttestation` in `src/oracle/attestation/attestation-verifier.ts`
checks it and returns a tier.

This tier is separate from the [trust tier](#trust-tiers) in the bitmask. It
is not packed into the on-chain `u128`.

> **Status:** the verifier is a standalone module. No ingestion path calls it
> yet, and the repository ships no `TeeVerifier` implementation for either
> TEE type. Callers must supply the verifiers, pinned roots, allowlists and
> nonce store.

### Attestation tiers

| Tier | Meaning |
|---|---|
| `attested` | An attestation was supplied and passed every check |
| `base` | No attestation was supplied. The reading stays valid, but nothing about its origin was verified |
| `failed` | An attestation was supplied and failed a check. Never downgraded to `base` |

### Verification steps

Checks run in this order and stop at the first failure:

| # | Check | `failureReason` on failure |
|---|---|---|
| 1 | The attestation is an object | `malformed-quote` |
| 2 | `teeType` is `aws-nitro` or `sgx` | `unsupported-tee-type` |
| 3 | `quote`, `nonce` and `payloadHash` are present | `missing-quote`, `nonce-mismatch`, `payload-hash-mismatch` |
| 4 | The quote (hex or base64) decodes to at least one byte | `malformed-quote` |
| 5 | The quote is within the size limit (64 KiB by default) | `oversized-quote` |
| 6 | A verifier is registered for the TEE type | `unsupported-tee-type` |
| 7 | A pinned vendor root is configured | `vendor-root-unavailable` |
| 8 | The vendor CRL is reachable, if a probe is configured. This checks availability only, not whether a certificate is revoked | `crl-unavailable` |
| 9 | The quote parses and contains a measurement | `malformed-quote` |
| 10 | The quote signature validates against the pinned root | `invalid-quote-signature`, or `verifier-error` if the verifier throws or returns a non-boolean |
| 11 | The current time is inside the quote's validity window, for whichever bounds the quote carries | `quote-not-yet-valid`, `quote-expired` |
| 12 | The nonce matches the one issued for the request | `nonce-mismatch` |
| 13 | The nonce was not used before, if a replay store is configured | `nonce-replayed`, or `verifier-error` if the lookup throws |
| 14 | The payload hash matches the hash of the canonicalized reading (SHA-256 by default) | `payload-hash-mismatch` |
| 15 | The measurement is in the allowlist for the TEE type. A missing or empty allowlist fails | `unknown-measurement` |

For steps 12 and 14, the nonce and hash embedded in the quote are used when
present. Otherwise the values from the submission are used, and those are not
covered by the quote signature.

### Verification result

| Field | Set when |
|---|---|
| `tier`, `attested` | Always. `attested` is `true` only for the `attested` tier |
| `policyVersion` | Always. Defaults to `attestation-policy-v1` |
| `failureReason`, `detail` | The tier is `failed` |
| `teeType` | The TEE type was recognised |
| `measurement` | The quote was parsed (step 9 onwards) |

The verifier only returns this result. It writes nothing to the database, and
the evidence tables below have no attestation columns.

## Stored evidence

`src/db/migrations/004_oracle_evidence.sql` defines two append-only tables
that link a reading to a decision and its settlement. `EvidenceStore` in
`src/oracle/evidenceStore.ts` is their intended write path. It is not
registered in a module yet.

### `oracle_evidence`

One row per reading as ingested. `UPDATE`, `DELETE` and `TRUNCATE` are
rejected by triggers.

| Column | Description |
|---|---|
| `id` | UUID assigned when the reading is queued |
| `source` | Source tag taken from the reading message, e.g. `CoinGecko`, or `unknown` |
| `coverage_type` | PascalCase coverage type |
| `normalized_value` | Reading value, `NUMERIC(20, 6)` |
| `raw_payload` | The reading as JSON text, with credentials in URLs redacted, cut off at 4096 characters |
| `observed_at` | When the value was observed |
| `ingested_at` | When the row was inserted |

### `oracle_decisions`

One row per settlement decision, written before the payout transaction is
submitted. `DELETE` is rejected, and `UPDATE` may only change the three
settlement columns.

| Column | Description |
|---|---|
| `id` | UUID of the decision. Not the 64-bit [decision id](#decision-id) in the bitmask |
| `reading_ids` | `oracle_evidence.id` values the decision used. Not enforced by a foreign key |
| `chosen_value` | Value the decision was made on, `NUMERIC(20, 6)` |
| `rule` | Rule that produced the decision |
| `policy_id` | Policy being settled |
| `payout_amount` | Payout, `NUMERIC(38, 18)` |
| `decided_at` | When the decision was recorded |
| `settlement_status` | `pending`, `confirmed` or `unconfirmed` |
| `settlement_tx_hash` | Settlement transaction hash, once known |
| `settled_at` | When the settlement outcome was recorded |

`002_oracle_trust_engine.sql` and `004_horizon_ledger_finality.sql` also
create a table named `oracle_decisions`, with different columns. If one of
them ran first, `004_oracle_evidence.sql` fails and rolls back, so check
which definition a database has before querying it.

### Write failures

| Failure | Outcome |
|---|---|
| More than 1000 readings are queued | The new reading is dropped and logged; `recordReading` returns `null` |
| A reading insert fails | The error is logged and the reading is not retried |
| A decision insert fails | `recordDecision` rejects, and the caller must not submit the settlement |
| A settlement update fails | The error is logged and the row stays `pending` for reconciliation |

## Evidence spool records

The spool (`src/oracle/evidence/evidence-spool.ts`) writes `EvidenceRecord`
values as NDJSON to a local write-ahead log. `OracleEvidenceBuffer`
(`src/oracle/evidence/oracle-evidence-buffer.ts`) then flushes them to
Postgres via the `EvidenceStore` interface in
`src/oracle/evidence/evidence-record.ts`. That interface is unrelated to the
`EvidenceStore` class above. `EvidenceRecord` is a discriminated union of
`SequencedEvidence` (for real readings and decisions) and `EvidenceGap` (for
runs of sequence numbers that could not be made durable).

### SequencedEvidence fields

`SequencedEvidence` extends `EvidenceEntry` with a sequence number assigned
at the moment the record is accepted:

| Field | Type | Description |
|---|---|---|
| `seq` | `number` | Strictly increasing sequence number; gaps indicate lost records |
| `kind` | `"reading"` \| `"decision"` \| `"rejected_reading"` | Record kind |
| `coverageType` | `string` | PascalCase coverage type, e.g. `"StablecoinDepeg"` |
| `value` | `number` | Numeric value at the time of this record |
| `severity` | `string` | Severity level, e.g. `"low"`, `"medium"`, `"high"`, `"triggered"` |
| `source` | `string` | Primary source tag, e.g. `"coingecko"` or `"consensus"` |
| `recordedAt` | `number` | Wall-clock time the evidence was produced (ms) |
| `payload` | `unknown` | Full structured payload: the reading or decision with its observations |

### EvidenceGap fields

A gap record marks a run of sequence numbers that could not be made durable:

| Field | Type | Description |
|---|---|---|
| `seq` | `number` | Sequence number of this gap record |
| `kind` | `"gap"` | Always `"gap"` |
| `firstSeq` | `number` | First sequence number in the lost run |
| `lastSeq` | `number` | Last sequence number in the lost run |
| `lostCount` | `number` | Number of records lost (`lastSeq - firstSeq + 1`) |
| `openedAt` | `number` | Wall-clock time the gap started (ms) |
| `closedAt` | `number` | Wall-clock time the gap was closed (ms) |
| `reason` | `string` | Human-readable explanation of the loss |
| `recordedAt` | `number` | Wall-clock time the gap record itself was written (ms) |

## Decoding in a contract (Rust sketch)

```rust
let version  = (p >> 124) & 0xF;
let tier     = (p >> 120) & 0xF;
let sources  = (p >> 112) & 0xFF;
let ts_secs  = ((p >> 64) & 0xFF_FFFF_FFFF) as u64;
let decision = (p & 0xFFFF_FFFF_FFFF_FFFF) as u64;
assert!(version == 1);
```

A consumer that only wants corroborated data can require `tier >= 2`; one
that cares about freshness can compare `ts_secs` with the ledger timestamp.
