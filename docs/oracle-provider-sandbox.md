# Oracle provider sandbox

The provider sandbox lets a data provider outside the core team try the
provider submission API end to end. You submit signed readings and then see
how corroboration treated them: which consensus decisions were made, and
which readings were rejected and why. Nothing reaches production feeds and
nothing is published on-chain.

## Running a sandbox deployment

```bash
ORACLE_SANDBOX_MODE=true STELLAR_NETWORK=testnet npm run start
```

To try it on a fresh clone without Postgres, Redis or an RPC endpoint, add
the contributor mode as well (see the note at the end of this page):

```bash
SANDBOX_MODE=true ORACLE_SANDBOX_MODE=true STELLAR_NETWORK=testnet npm run start
```

Startup fails in either of these cases:

- `ORACLE_RELAYER_SECRET` or `ORACLE_RELAYER_SECRET_ID` is set. A sandbox
  must not hold a key that can publish.
- `STELLAR_NETWORK` is `mainnet` / `public`.

## Isolation and retention

- All sandbox state lives in memory inside `OracleSandboxService`. The
  module has no Postgres, Redis, Soroban or relayer dependency, so no
  production code path can read sandbox data and nothing can be published.
- Readings older than the corroboration window are dropped. Decisions and
  rejections are purged after `ORACLE_SANDBOX_RETENTION_MS` (24h by
  default). A restart clears everything, including registered providers.

| Variable | Default | Meaning |
|---|---|---|
| `ORACLE_SANDBOX_MIN_PROVIDERS` | `3` | Distinct providers that must agree before a decision is made |
| `ORACLE_SANDBOX_MAX_DEVIATION_RATIO` | `0.02` | Allowed relative distance from the median |
| `ORACLE_SANDBOX_WINDOW_MS` | `300000` | Corroboration window; older readings are `stale` |
| `ORACLE_SANDBOX_MAX_FUTURE_SKEW_MS` | `30000` | How far ahead of server time `observedAt` may be |
| `ORACLE_SANDBOX_MAX_PROVIDERS` | `500` | Registry size cap |
| `ORACLE_SANDBOX_MAX_SUBMISSIONS_PER_MINUTE` | `60` | Per-provider rate limit (rolling minute) |
| `ORACLE_SANDBOX_RETENTION_MS` | `86400000` | Decisions and rejections are purged after this (24h) |

Each feed also has an absolute tolerance floor (for example 0.5 percentage
points for `MarketCrash`), so feeds whose value sits near zero still
corroborate. `GET /sandbox/oracle` returns the policy that is in effect.

## Signing with `scripts/sandbox-sign-reading.ts`

Providers sign with a Stellar ed25519 keypair. The provider id is the public
key (`G…`). Don't sign payloads by hand. Use
`scripts/sandbox-sign-reading.ts`, which builds the canonical message, signs
it for the `sandbox` domain and prints a request body ready to pipe into
`curl`.

The script reads the provider's secret key from `PROVIDER_SECRET` and accepts
exactly two commands. It takes no flags.

| Command | Arguments | Output (one line of JSON on stdout) |
|---|---|---|
| `register` | `<name>` (defaults to `sandbox provider`) | Body for `POST /sandbox/oracle/providers` |
| `reading` | `<feed> <decimal value>` | Body for `POST /sandbox/oracle/readings` |

`<feed>` must be one of the sandbox feeds: `StablecoinDepeg`, `MarketCrash`,
`LiquidationShield`, `SmartContractRisk` or `FlightDelay`. The script doesn't
check the feed name. An unknown feed is rejected by the API as `unknown_feed`.

### Register a provider

```bash
export PROVIDER_SECRET=S...   # a throwaway testnet key
npx ts-node scripts/sandbox-sign-reading.ts register "Acme Feeds"
```

```json
{"providerId":"GAA27I2C…MGLO","name":"Acme Feeds","signature":"LAA+FRrE…218Cw=="}
```

### Sign a reading

```bash
npx ts-node scripts/sandbox-sign-reading.ts reading StablecoinDepeg 0.9998
```

```json
{"feed":"StablecoinDepeg","value":"0.9998","observedAt":"2026-12-21T15:57:48.703Z","nonce":"774e717f7c9936e76b2fe55c","providerId":"GAA27I2C…MGLO","signature":"k9bhmRcs…NR2BQ=="}
```

The script fills in `observedAt` with the current time and `nonce` with 24
random hex characters. Every run therefore produces a fresh, non-replayed
submission. Because `observedAt` is set when the script runs, submit the
output straight away (or pipe it, as below). Otherwise the reading goes
`stale` once it falls outside `ORACLE_SANDBOX_WINDOW_MS`.

### Errors

The script prints these to stderr and exits with status `1`:

| Message | Cause |
|---|---|
| `Set PROVIDER_SECRET to the provider's Stellar secret key (S...)` | `PROVIDER_SECRET` is unset or empty |
| `usage: reading <feed> <decimal value>` | `reading` was called without both arguments |
| `usage: register <name> \| reading <feed> <value>` | Missing or unknown command |

### What gets signed

You need this section only if you are writing your own client in another
language. Signatures are plain ed25519 signatures, base64-encoded, over the
UTF-8 bytes of these messages, with lines joined by `\n`:

```
refract-oracle-reading:v1
sandbox
<providerId>
<feed>
<value>
<observedAt>
<nonce>
```

```
refract-oracle-provider-registration:v1
sandbox
<providerId>
<name>
```

- `value` is a decimal string, for example `0.9998` or `-30.12`.
- `observedAt` is an ISO-8601 timestamp.
- `nonce` is 8–128 characters from `[A-Za-z0-9_-]`, never reused by the same provider.

The second line is the deployment domain. A signature made for the sandbox
therefore never verifies on a production deployment. The server checks
readings with `verifyReadingSignature("sandbox", …)` in
`src/oracle/sandbox/provider-submission.ts` and registrations against
`registrationMessage(…)` in `src/oracle/sandbox/oracle-sandbox.service.ts`.

The second line is the deployment domain. A signature made for the sandbox
therefore never verifies on a production deployment. The reference
implementations are `signReading` and `canonicalReadingMessage` in
`src/oracle/sandbox/provider-submission.ts`, and `registrationMessage` in
`src/oracle/sandbox/oracle-sandbox.service.ts`.

The sandbox does not use TEE attestation. The hardware attestation checks
in `src/oracle/attestation/attestation-verifier.ts` (Nitro / SGX quotes,
attestation tiers) belong to the production reading path and are not part of
signing a sandbox reading. A sandbox submission carries only the fields
above plus `signature`.

### The signing script

`scripts/sandbox-sign-reading.ts` builds and signs both payloads and prints
one line of JSON, ready to pipe into `curl`. It has no flags: it reads the
key from the environment and takes positional arguments only.

```
PROVIDER_SECRET=S... npx ts-node scripts/sandbox-sign-reading.ts register [<name>]
PROVIDER_SECRET=S... npx ts-node scripts/sandbox-sign-reading.ts reading <feed> <value>
```

| Input | Meaning |
|---|---|
| `PROVIDER_SECRET` (env, required) | The provider's Stellar secret key (`S…`). The script derives `providerId` from it. |
| `register [<name>]` | Signs the registration message. `name` defaults to `sandbox provider`. Prints `{ providerId, name, signature }`. |
| `reading <feed> <value>` | Signs a reading with `signReading("sandbox", …)`. `value` is passed through as the decimal string you type. Prints `{ feed, value, observedAt, nonce, providerId, signature }`. |

For a reading the script fills in two fields itself:

- `observedAt` is the current time (`new Date().toISOString()`), so submit
  the output straight away. A reading older than `ORACLE_SANDBOX_WINDOW_MS`
  is rejected as `stale`.
- `nonce` is 24 random hex characters, new on every run. Re-sending the same
  output is rejected as `replayed_nonce`; run the script again instead.

If `PROVIDER_SECRET` is missing, the command is unknown, or `reading` is
missing `<feed>` or `<value>`, the script prints a usage line to stderr and
exits `1`. It does not check the feed name or value format; the server does
that and answers with `invalid_shape` or `unknown_feed`.

## Walkthrough

```bash
export PROVIDER_SECRET=S...   # a throwaway testnet key
API=http://localhost:4001     # PORT from your .env (the server defaults to 3000)

# 1. Register (the signature proves you own the key)
npx ts-node scripts/sandbox-sign-reading.ts register "Acme Feeds" |
  curl -s -XPOST $API/sandbox/oracle/providers -H 'content-type: application/json' -d @-

# 2. Submit a reading (signed with a fresh observedAt and nonce on every run)
npx ts-node scripts/sandbox-sign-reading.ts reading StablecoinDepeg 0.9998 |
  curl -s -XPOST $API/sandbox/oracle/readings -H 'content-type: application/json' -d @-

# 3. Inspect
curl -s $API/sandbox/oracle/feeds/StablecoinDepeg
curl -s "$API/sandbox/oracle/decisions?feed=StablecoinDepeg"
curl -s "$API/sandbox/oracle/rejections?providerId=G..."
```

A single provider's reading stays `awaiting_corroboration` until
`ORACLE_SANDBOX_MIN_PROVIDERS` distinct providers (3 by default) have
reported. To see a decision on your own, register and submit from that many
keys.

`POST /readings` always answers `202` with a trace:

| `status` | Meaning |
|---|---|
| `rejected` | Failed a check before corroboration; see `rejection.reason` |
| `awaiting_corroboration` | Accepted into the window; `corroboration.providers` of `required` so far |
| `decided` | Triggered a decision (`decision`). If your reading was an outlier, `rejection` is set too |

## How corroboration decides

1. Keep each provider's latest reading in the window. A provider never counts twice.
2. Once `minProviders` distinct providers have reported, take the median.
3. Readings further than `max(|median| × ratio, feed floor)` from the median are outliers.
4. If the readings that agree still meet `minProviders`, the decision is
   `accepted` and its value is their median. Otherwise it is `rejected`
   with reason `insufficient_agreement`.

Every decision has `published: false`.

## Rejection reasons

| Reason | Cause |
|---|---|
| `invalid_shape` | Missing or malformed field (all problems are listed) |
| `unknown_feed` | Feed not one of the sandbox feeds |
| `unregistered_provider` | Register the key first |
| `from_future` / `stale` | `observedAt` outside the accepted time range |
| `bad_signature` | Signature does not verify for `providerId` and domain `sandbox` |
| `rate_limited` | Over `ORACLE_SANDBOX_MAX_SUBMISSIONS_PER_MINUTE` for this provider |
| `replayed_nonce` | Nonce already used by this provider |
| `outlier` | Too far from the median in a decision (links `decisionId`) |
| `insufficient_agreement` | Not enough providers agreed (feed-level, links `decisionId`) |

The signature is checked before the nonce is recorded. A forged request
therefore cannot use up a real provider's nonce.

This is separate from `SANDBOX_MODE`, the contributor mode that replaces
Postgres, Redis and RPC with mocks. The two flags can be combined.
