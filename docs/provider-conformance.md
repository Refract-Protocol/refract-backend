# Provider Adapter Conformance

Third-party data sources must pass the conformance checks in
`src/oracle/source-conformance.ts` before they can be assigned consensus
weight. The same module runs locally for providers and inside the backend
admission gate, so both use one definition of "compliant".

## Conformance checklist

1. Run the adapter checks with `runConformance` (see [Running the checks](#running-the-checks)).
2. Run the sandbox sign-reading harness against a sandbox deployment (see [Sandbox sign-reading harness](#sandbox-sign-reading-harness)).
3. Read the report's "does not prove" list and complete the manual checks it names.
4. Certify with `buildCertificationRecord` (see [Certification and expiry](#certification-and-expiry)).

## Running the checks

There is no packaged conformance CLI. `runConformance` is a library call, so
you run it from a short script against your own adapter. Then run the replay
scenarios and the feed config lint, which apply the same rules the backend
enforces at startup and during consensus. Every command below runs offline,
from the repo root, after `npm install`. None of them needs Postgres, Redis,
or `SANDBOX_MODE`.

### Running the checks locally

**1. Adapter conformance (`runConformance`).** Save this as
`conformance-check.local.ts` in the repo root and swap in your adapter and
signature verifier:

```ts
import { ProviderAdapter, runConformance } from "./src/oracle/source-conformance";

const adapter: ProviderAdapter = {
  async fetch(coverageType) {
    // Call your provider here, or return a canned fixture to run offline.
    return { coverageType, value: 0.9998, timestamp: Date.now(), nonce: `n-${coverageType}`, signature: "..." };
  },
};

runConformance("my-source", adapter, {
  coverageTypes: ["StablecoinDepeg"],
  verifySignature: (submission) => verifyWithYourKey(submission),
  now: Date.now(),
}).then((report) => {
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.passed ? 0 : 1;
});
```

```bash
npx ts-node conformance-check.local.ts
```

A passing run exits `0` and prints a report with `"passed": true` at the top
level and on every entry in `checks`:

```json
{
  "reportVersion": 1,
  "specVersion": "1.0.0",
  "sourceId": "my-source",
  "passed": true,
  "checks": [
    { "id": "adapter_timeout", "passed": true, "detail": "adapter responded in time" },
    { "id": "schema", "passed": true, "detail": "submissions match the declared schema" },
    { "id": "units_scale", "passed": true, "detail": "StablecoinDepeg: value scales to a safe integer" },
    ...
  ]
}
```

A failing run exits `1`. Failures appear in the report itself: find the
entries in `checks` with `"passed": false` and read their `detail`, which
holds the first failure for that check. For example, a value with too many
decimal places gives:

```json
{ "id": "units_scale", "passed": false,
  "detail": "StablecoinDepeg: value 0.99981234567 has more precision than the on-chain scale; would be silently rounded" }
```

Go by `passed`, not by the wording of `detail`. A passing check's `detail`
can describe the condition it checked for. For example, `replay` reports
"nonce … was already used" even when it passed. The [Checks](#checks)
table lists what each `id` enforces.

**2. Replay scenarios.** These run recorded provider behaviour (outages,
5xx responses, clock skew, malformed payloads, diverging values) through the
consensus pipeline:

```bash
npx ts-node scripts/oracle-scenario.ts --list         # names of the bundled scenarios
npx ts-node scripts/oracle-scenario.ts source-5xx     # run one scenario
```

Scenarios live in `test/oracle/replay/scenarios/`. A passing run exits `0`
and prints the scenario's decisions as JSON on stdout, one per tick, each with
`action`, `reason`, and a per-source `status` (`ok`, `http_5xx`, and so on).
When a decision differs from the scenario's `expect` list, or the scenario
name or fixture is bad, the script prints one line to stderr and exits `1`:

```
oracle-scenario failed: Scenario "baseline-pay" tick 120000: expected no_action, got pay (triggered)
```

The tick is the offset in milliseconds from the scenario start.

**3. Feed config lint.** This checks the feed and quorum config that
registers your source, using the backend's startup rules:

```bash
npx ts-node scripts/oracle-config-lint.ts --file docs/oracle-feeds.example.json --network testnet
npx ts-node scripts/oracle-config-lint.ts --file path/to/your-feeds.json --network mainnet --strict
```

A passing run prints a summary line and `OK`:

```
Oracle feed config (file docs/oracle-feeds.example.json): 5 feed(s), 0 error(s), 1 warning(s)
  warning: SINGLE_SOURCE [smart-contract-risk] Feed trusts one source with no corroboration
OK
```

Each finding is printed as `error:` or `warning:` with a code and the feed id
in brackets, followed by `FAILED`. Exit codes:

| Exit code | Meaning |
|---|---|
| `0` | No errors. With `--strict`, no warnings either. |
| `1` | Findings. Errors always fail; warnings fail only with `--strict`. |
| `2` | Usage error, or the config file is missing or malformed. |

## Running conformance checks locally

Before you ask for consensus weight, run the same config, bootstrap and
endpoint-health checks the backend runs, against your own feed config. You
need Node and `npm install` in a checkout of this repo. You do not need
Postgres: every command below runs without `DATABASE_URL`.

### 1. Write a local feed config

Start from the reference config and add your source to the feed it serves:

```bash
mkdir -p config
cp docs/oracle-feeds.example.json config/oracle-feeds.local.json
```

Each source needs a unique `id`, an `adapter` the backend knows
(`coingecko`, `defillama`, `horizon` or `mock`) and the adapter's `params`.
Set `operator` to your organisation. The quorum rules count independent
operators, so two sources run by the same operator are not independent.

### 2. Lint the config

`scripts/oracle-config-lint.ts` applies the rules the backend applies at
startup:

```bash
npx ts-node scripts/oracle-config-lint.ts --file config/oracle-feeds.local.json --network testnet
```

Against the unmodified example config the output is:

```
Oracle feed config (file docs/oracle-feeds.example.json): 5 feed(s), 0 error(s), 1 warning(s)
  warning: SINGLE_SOURCE [smart-contract-risk] Feed trusts one source with no corroboration
OK
```

Add `--strict` to treat warnings as errors, the way CI does. With `--strict`
the same config prints `FAILED` and exits `1`. Add `--json` for a
machine-readable report. Exit codes: `0` clean, `1` findings, `2` usage error
or unreadable config.

### 3. Bootstrap your source's history

`scripts/oracle-bootstrap.ts` backfills history for a new source, builds its
baseline and checks it against the other sources of the same feed. Use
`--dry-run` to keep everything in memory. Pass `--source` once per source,
in the form `<sourceId>:<adapter>[:key=value,...]`, and include an existing
source of the feed so yours is corroborated against it:

```bash
npx ts-node scripts/oracle-bootstrap.ts --feed stablecoin-depeg \
  --source cg-usdc:coingecko:coinId=usd-coin \
  --source cg-usdt:coingecko:coinId=tether \
  --dry-run
```

The run fetches real history from the adapter's API. A passing run prints
one `warm` line per source:

```
stablecoin-depeg/cg-usdc: warm — 720 samples, coverage 1, corroboration 1, reputation 0.8
stablecoin-depeg/cg-usdt: warm — 719 samples, coverage 0.9986, corroboration 1, reputation 0.8
```

Sample counts and coverage vary with the lookback window. A source that is
not `warm` has too few samples (`--min-samples`, default 24) or disagrees
with its peers by more than `--tolerance-bps` (default 100). Run
`npx ts-node scripts/oracle-bootstrap.ts --help` for every option.

Without `DATABASE_URL` the script uses an in-memory store and prints
`DATABASE_URL is not set; running as --dry-run`. It does not read
`SANDBOX_MODE`.

### 4. Check endpoint health against your local provider

The backend tracks the health of each provider endpoint with
`src/oracle/endpoints/endpoint-health.ts`. To point an adapter at a provider
you run locally, set `ORACLE_ENDPOINTS_<ADAPTER>` to a comma-separated
`label=url` list in priority order:

```bash
export ORACLE_ENDPOINTS_COINGECKO=local=http://127.0.0.1:4010/api/v3
```

Start the API with `SANDBOX_MODE=true` so it uses in-memory stores instead
of Postgres:

```bash
SANDBOX_MODE=true npm run start:dev
```

`GET /api/v1/oracle/endpoints/health` then returns one entry per adapter. To
print the registry's snapshot without starting the API:

```bash
npx ts-node --transpile-only -e '
  const { ProviderEndpointRegistry } = require("./src/oracle/endpoints/provider-endpoint.registry");
  console.log(JSON.stringify(new ProviderEndpointRegistry().snapshot(), null, 2));
'
```

It prints one entry per adapter. The `coingecko` entry is:

```json
{
  "adapter": "coingecko",
  "active": "local",
  "endpoints": [
    {
      "label": "local",
      "url": "http://127.0.0.1:4010/api/v3",
      "status": "degraded",
      "consecutiveFailures": 0,
      "consecutiveSuccesses": 0,
      "latencyEwmaMs": null,
      "successes": 0,
      "failures": 0,
      "lastError": null,
      "lastSuccessAt": null,
      "lastFailureAt": null,
      "retryAt": null
    }
  ]
}
```

A new endpoint starts as `degraded` and becomes `healthy` after
`ORACLE_ENDPOINT_SUCCESS_THRESHOLD` (default 2) consecutive successful calls
that are faster than `ORACLE_ENDPOINT_SLOW_MS` (default 2000). After
`ORACLE_ENDPOINT_FAILURE_THRESHOLD` (default 3) consecutive failures it goes
`down` for `ORACLE_ENDPOINT_COOLDOWN_MS` (default 30000), then `probing`. If
your endpoint keeps going `down` or stays `degraded` from slow responses, fix
that before you certify. Feeds fail over away from an endpoint in that state.

### 5. Run the adapter checks

Run `runConformance` against your adapter as shown in
[Running the checks](#running-the-checks), then continue with the
[conformance checklist](#conformance-checklist).

## Checks

| id                    | What it enforces                                                              |
|-----------------------|-------------------------------------------------------------------------------|
| `adapter_timeout`     | `fetch` settles within the adapter timeout (default 5s)                       |
| `adapter_error`       | Rejections are `Error` instances                                              |
| `schema`              | Required fields present with the right types; `coverageType` echoes the request |
| `units_scale`         | Value scales to the on-chain integer via `scaleOracleValue` without silent rounding |
| `timestamp_not_future`| Timestamp is at most 5s ahead of the backend clock                            |
| `timestamp_fresh`     | Timestamp is at most 60s old (configurable)                                   |
| `signature`           | Signature passes the injected verifier                                        |
| `replay`              | Each nonce is used once across the run                                        |

A check passes only if it passes for every submission. The report lists the
first failure detail for each failing check.

## Sandbox sign-reading harness

`scripts/sandbox-sign-reading.ts` produces the signed payloads that the
oracle provider sandbox accepts. Use it to check that your key and signing
code produce submissions the sandbox API accepts. Set up the sandbox first
with [`docs/oracle-provider-sandbox.md`](./oracle-provider-sandbox.md).

The harness only signs. It does not call the sandbox, check values, or
verify signatures. The sandbox does all of that when it receives the
payload.

### Inputs

| Input | Meaning |
|---|---|
| `PROVIDER_SECRET` env var | Required. Your Stellar secret key (`S…`). Use a throwaway testnet key. |
| `register <name>` | Signs a registration. `name` defaults to `sandbox provider`. |
| `reading <feed> <value>` | Signs a reading. `value` is a decimal string such as `0.9998`. `observedAt` is the current time and `nonce` is random. |

```bash
PROVIDER_SECRET=S... npx ts-node scripts/sandbox-sign-reading.ts register "Acme Feeds"
PROVIDER_SECRET=S... npx ts-node scripts/sandbox-sign-reading.ts reading StablecoinDepeg 0.9998
```

### Output and exit codes

On success the script prints one line of JSON to stdout and exits `0`.

- `register` prints `{"providerId","name","signature"}`.
- `reading` prints `{"providerId","feed","value","observedAt","nonce","signature"}`.

| Exit code | Cause |
|---|---|
| `0` | Payload printed |
| `1` | `PROVIDER_SECRET` is unset, a `reading` argument is missing, or the command is unknown |
| `1` | `PROVIDER_SECRET` is not a valid secret key. Node prints an uncaught-exception stack trace. |

### What a passing run looks like

1. The script exits `0` and stdout is a single line of valid JSON with the
   fields above.
2. Piping the output to the sandbox API succeeds. `POST /readings` answers
   `202`, and its `status` is `awaiting_corroboration` or `decided`, not
   `rejected`. See [Rejection reasons](./oracle-provider-sandbox.md#rejection-reasons)
   if it is `rejected`.

### What the harness covers and what it does not

The harness is a signer, so the sandbox is what verifies. Use the harness
to confirm the signing path. Check these yourself:

- Value shape and precision. The harness does not validate `value`. A bad
  value is still signed, and the sandbox rejects it as `invalid_shape`.
- Feed names. The harness does not check the feed against the sandbox feed
  list. The sandbox rejects an unknown feed as `unknown_feed`.
- Accuracy of the value. The harness takes whatever number you pass.
- Corroboration. A single run never reaches `minProviders`. Test agreement
  and outlier handling with several registered providers, and check
  `GET /sandbox/oracle/decisions` and `/rejections`.
- Timing and rate limits. Readings from the harness use the current time,
  so the harness does not test staleness or per-minute rate limits.
- Production signing. Sandbox signatures use the `sandbox` domain and never
  verify on a production deployment. Production signing needs its own check.

## Report

`ConformanceReport` carries `reportVersion` and `specVersion`. Reports are
versioned so the gate can reject results produced under a spec it no longer
accepts.

## Certification and expiry

A passing report becomes a `CertificationRecord` via
`buildCertificationRecord`, valid for 30 days by default. The gate
(`assessAdmission`) fails closed: a source is admitted only with a passing,
unexpired record issued against the current `specVersion` and
`reportVersion`. Any breaking change to the spec bumps `specVersion`, which
requires re-certification.

## Producing a signed submission

The conformance run needs submissions your key has actually signed, and the
signature is the part that is easy to get wrong: it is base64 over the UTF-8
bytes of a specific message, and a signature made for one deployment domain
does not verify against another.

`scripts/sandbox-sign-reading.ts` produces both payloads, so you do not have
to reimplement the message format to try the flow:

```bash
PROVIDER_SECRET=S... npx ts-node scripts/sandbox-sign-reading.ts register "My Feed Co"
PROVIDER_SECRET=S... npx ts-node scripts/sandbox-sign-reading.ts reading StablecoinDepeg 0.9998
```

The output is ready to pipe into `curl`. The message formats it implements,
and the domain line that binds a signature to one deployment, are set out in
[`oracle-provider-sandbox.md`](./oracle-provider-sandbox.md#signing).

## What a passing report proves

- The adapter returns well-formed submissions for the declared coverage types.
- Values convert to the on-chain integer scale without precision loss.
- Timestamps are not future-dated and are fresh at check time.
- Signatures verify under the key you supplied.
- Nonces are not reused within the run.

## What a passing report does not prove

- That the underlying data is accurate or was not manipulated upstream.
- Anything about the provider's infrastructure security.
- Rate-limit and backoff behaviour under sustained load.
- Stability over time. Certification is a point-in-time check that expires.
