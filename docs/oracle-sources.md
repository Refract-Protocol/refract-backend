# Oracle source independence

Corroboration is only meaningful when sources have distinct upstream data.
Each provider is an `OracleSourceAdapter` (`src/oracle/adapters/source-adapter.ts`)
registered via `OracleSourceRegistry.register()` (`src/oracle/adapters/source-registry.ts`).
`corroborate()` classifies a feed as `corroborated`, `single_source`, `divergent`
or `unavailable`. Feed-to-source mapping lives in `COVERAGE_FEED_SOURCES`
(`src/common/coverage-catalog.ts`).

## Registered adapters

| Adapter class | File | `id` | Metrics provided | Auth |
|---|---|---|---|---|
| `CoinGeckoAdapter` | `src/oracle/adapters/coingecko.adapter.ts` | `coingecko` | `usdc.usd.price`, `xlm.usd.change_24h_pct` | none |
| `DefiLlamaAdapter` | `src/oracle/adapters/defillama.adapter.ts` | `defillama` | `protocol.tvl.change_24h_pct` | none |
| `HorizonAdapter` | `src/oracle/adapters/horizon.adapter.ts` | `horizon` | `stellar.ledger.latest` | none |

Horizon supplies on-chain context for `MarketCrash` readings (latest closed
ledger sequence) rather than a price signal. It is deliberately not counted as
a second price source.

Note: `src/oracle/adapters/` is a separate, metric-keyed pipeline
(`OracleSourceRegistry`, with `coingecko`, `defillama` and `horizon` adapters).
It is not constructed by the production startup path, and `horizon` appears only
there. Feed config validation (`KNOWN_ADAPTERS` in
`src/oracle/config/oracle-feed-config.ts`) accepts that adapter set, so the two
lists do not match yet.

## Metrics

Metric ids and their rules are defined in `src/oracle/adapters/metric-specs.ts`.
Values are rounded to `decimals` and rejected when outside `[min, max]` or older
than `maxAgeMs`.

| Metric id | Unit | Decimals | Min | Max | Max age | Provided by (`src/oracle/adapters/`) |
|-----------|------|----------|-----|-----|---------|--------------------------------------|
| `usdc.usd.price` | usd | 6 | 0 | 2 | 10 min | `coingecko` |
| `xlm.usd.change_24h_pct` | percent | 4 | -100 | 1000 | 10 min | `coingecko` |
| `protocol.tvl.change_24h_pct` | percent | 4 | -100 | 1000 | 6 h | `defillama` |
| `stellar.ledger.latest` | ledger | 0 | 1 | `Number.MAX_SAFE_INTEGER` | 2 min | `horizon` |

The price and TVL feeds in `createSourceRegistry` are keyed by feed kind
(`price`, `tvl`), not by these metric ids.

Example config: [`docs/oracle-feeds.example.json`](./oracle-feeds.example.json).

## Canonical values

Every adapter returns values in the unit specified by `METRIC_SPECS`
(`src/oracle/adapters/metric-specs.ts`): USD for prices, percent for 24h
changes, and ledger sequence number for chain context. Adapters translate the
provider-neutral subject (CoinGecko coin id / DeFiLlama protocol slug) to their
own symbols and reject non-finite or non-positive values.

## Known benign divergence

- **Price** (`usdc.usd.price`): CoinGecko is a volume-weighted aggregate across
  many exchanges. Set the corroboration tolerance to cover normal bid/ask spread.
- **TVL** (`protocol.tvl.change_24h_pct`): DeFiLlama community adapters read
  on-chain balances and may lag by hours. Use a wide tolerance and do not treat
  a stable offset as an anomaly.
- Observations older than `maxAgeMs` (from `METRIC_SPECS`) are dropped, so
  reporting lag from a slower provider degrades to `single_source` rather than
  producing a false divergence.

## Metric bounds and freshness

Bounds and maximum allowed age for each metric are defined in `METRIC_SPECS`:

| Metric | Unit | Decimals | Min | Max | Max age |
|---|---|---|---|---|---|
| `usdc.usd.price` | usd | 6 | 0 | 2 | 10 min |
| `xlm.usd.change_24h_pct` | percent | 4 | -100 | 1 000 | 10 min |
| `protocol.tvl.change_24h_pct` | percent | 4 | -100 | 1 000 | 6 h |
| `stellar.ledger.latest` | ledger | 0 | 1 | MAX_SAFE_INTEGER | 2 min |

## Feed configuration schema

Feed configuration is typed in `src/oracle/config/oracle-feed-config.ts` and
validated by `src/oracle/config/oracle-config.validator.ts`. The validator is
strict: unknown fields are rejected, so only the fields listed below are
accepted.

### Top-level object

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `version` | `number` | yes | — | Must equal `1` (`CONFIG_VERSION`). |
| `defaults` | `FeedDefaults` | no | `FEED_DEFAULTS` | Per-feed defaults merged into every feed by `resolveFeeds()`. |
| `feeds` | `FeedConfig[]` | yes | — | Non-empty array of feed definitions. |

### `defaults` (`FeedDefaults`)

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `pollIntervalMs` | `number` | no | `FEED_DEFAULTS.pollIntervalMs` | Positive integer; how often adapters are polled. |
| `freshnessWindowMs` | `number` | no | `FEED_DEFAULTS.freshnessWindowMs` | Positive integer; observations older than this are dropped. |
| `quorum.minSources` | `number` | no | `FEED_DEFAULTS.quorum.minSources` | Positive integer; minimum agreeing sources for corroboration. |
| `quorum.maxDeviationBps` | `number` | no | `FEED_DEFAULTS.quorum.maxDeviationBps` | Non-negative integer; maximum spread in basis points before a feed is `divergent`. |
| `publish.mode` | `string` | no | `FEED_DEFAULTS.publish.mode` | One of the allowed publish modes (`PublishMode`). |
| `publish.minIntervalMs` | `number` | no | `FEED_DEFAULTS.publish.minIntervalMs` | Non-negative integer; minimum time between publishes. |
| `settlesClaims` | `boolean` | no | `FEED_DEFAULTS.settlesClaims` | Whether the feed settles claims. |

### `feeds[]` (`FeedConfig`)

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `id` | `string` | yes | — | Non-empty, unique feed identifier. |
| `coverageType` | `string` | yes | — | One of the allowed coverage types (`CoverageType`). |
| `trustMode` | `string` | yes | — | One of the allowed trust modes (`TrustMode`). |
| `pollIntervalMs` | `number` | no | `defaults.pollIntervalMs` | Positive integer; overrides the default. |
| `freshnessWindowMs` | `number` | no | `defaults.freshnessWindowMs` | Positive integer; overrides the default. |
| `quorum` | `object` | no | `defaults.quorum` | See `quorum` below. |
| `sources` | `FeedSourceConfig[]` | yes | — | Non-empty array of source definitions. |
| `publish` | `object` | no | `defaults.publish` | See `publish` below. |
| `settlesClaims` | `boolean` | no | `defaults.settlesClaims` | Overrides the default. |

### `feeds[].quorum`

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `minSources` | `number` | no | `defaults.quorum.minSources` | Positive integer. |
| `maxDeviationBps` | `number` | no | `defaults.quorum.maxDeviationBps` | Non-negative integer. |

### `feeds[].sources[]` (`FeedSourceConfig`)

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `id` | `string` | yes | — | Non-empty, unique source identifier within the feed. |
| `adapter` | `string` | yes | — | Must be one of `KNOWN_ADAPTERS` (`coingecko`, `defillama`, `horizon`). |
| `operator` | `string` | no | — | Optional operator identifier. |
| `params` | `Record<string, unknown>` | no | — | Adapter-specific parameters. |
| `enabled` | `boolean` | no | `true` | Disabled sources are ignored during corroboration. |
| `weight` | `number` | no | `1` | Positive number used when weighting sources. |

### `feeds[].publish`

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `mode` | `string` | no | `defaults.publish.mode` | One of the allowed publish modes (`PublishMode`). |
| `minIntervalMs` | `number` | no | `defaults.publish.minIntervalMs` | Non-negative integer. |

### Defaults and resolution

`FEED_DEFAULTS` in `src/oracle/config/oracle-feed-config.ts` supplies the
default values for every optional field above. `resolveFeeds()` merges
`defaults` into each feed and then applies per-feed overrides, so a feed only
needs to specify `id`, `coverageType`, `trustMode` and `sources` when the
defaults are acceptable.

Example config: [`docs/oracle-feeds.example.json`](./oracle-feeds.example.json).
Validate it with `npm run oracle:config-lint`.

## Configuration

All endpoints are environment variables (see `.env.example`). No adapter
currently requires an API key.
