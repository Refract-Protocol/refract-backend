# Oracle provider HTTP client

This page describes what the code does today. Two modules make outbound calls to
CoinGecko, Horizon and DeFiLlama:

| Module | Status | Behaviour |
|--------|--------|-----------|
| `src/oracle/adapters/http-json.ts` (`getJsonWithEvidence`) | **Used by all three adapters.** | Single GET with a per-request timeout. No retry, no `Retry-After` handling, no response-size limit, no rate limit, no cache. |
| `src/oracle/httpClient.ts` (`ProviderHttpClient`) | **Implemented, not yet used by any adapter.** | Retry, time budgets, rate limits, cache. |

Adapters should not call `fetch` directly. Until adapters move to `ProviderHttpClient`,
the retry, rate-limit and cache sections below do **not** apply to live adapter traffic.

## Adapter helper: `getJsonWithEvidence` (http-json.ts)

```ts
const { data, evidence } = await getJsonWithEvidence<T>(url, params, timeoutMs, http?);
```

- `url`: base URL. `params`: optional query parameters (serialised into the full URL).
- `timeoutMs`: per-request axios timeout in milliseconds. Adapters pass `ctx.timeoutMs`
  from `AdapterContext` (`src/oracle/adapters/source-adapter.ts`).
- `http`: optional axios instance. When omitted, a shared default instance is used, configured
  with keep-alive HTTP/HTTPS agents. Those agents are torn down by `destroyHttpJsonAgents()`
  (called on shutdown/tests).

### Timeout

- Each request is sent through axios with `timeout: timeoutMs`. There is no separate
  connect/read timeout split.
- A timeout rejects with an `HttpJsonError` of kind `timeout` (see below).

### Retry and size limits

- **No retry** on timeout, network error or 5xx.
- **No `Retry-After` handling.**
- **No response-size limit** is enforced by this helper; the body is read in full as text.

### Evidence

- The response body is read as text, hashed with SHA-256, and truncated to a 512-character
  excerpt.
- Evidence records: `url` (full URL including params), `status`, `bodySha256`, `bytes`,
  `excerpt` and `capturedAt`.
- The body is then parsed with `JSON.parse`. Invalid JSON throws a `SyntaxError`.

### Errors

Failures are thrown as `HttpJsonError` (not `ProviderHttpError`):

- `kind: "timeout"` — axios `ECONNABORTED`/`ETIMEDOUT`; message `request timed out: ...`.
- `kind: "network"` — other transport failures; message `request failed: ...`.
- `kind: "http"` — non-2xx responses; message `upstream responded <status>: <excerpt>`, with
  `status` and `bodyExcerpt` set.
- `retryable` getter: `true` for `timeout`, `network`, or `status >= 500`.
- Invalid JSON still throws a `SyntaxError` (not an `HttpJsonError`).

### Correlation ID forwarding

- When an inbound request has a correlation ID (set by
  `src/common/correlation-id.middleware.ts`), it is read from the active request context and
  sent on the outbound provider request as the `x-correlation-id` header. If no correlation ID
  is active (e.g. background jobs or unit tests), the header is omitted entirely.

## ProviderHttpClient (httpClient.ts)

```ts
const client = new ProviderHttpClient(PROVIDER_DEFAULTS.coingecko, cacheService);
const data = await client.getJson(url, {
  cacheKey: "simple-price:xlm,usdc", // optional; requests sharing a key share one upstream call
  ttlMs: feedFreshnessMs,            // optional; enables caching, never serves older than this
  budgetMs: cycleRemainingMs,        // required; retries + backoff must fit in this
  headers: { ... },                  // optional
});
```

`getJson<T>` resolves to the parsed JSON body. It does not return evidence.

### Retry

- Attempts = `maxRetries + 1`. Defaults: `maxRetries: 2`, so 3 attempts.
- Each attempt's timeout is `min(timeoutMs, remaining budget)`. Defaults: `timeoutMs: 5000`.
- Retried: `timeout`, `network`, `http_5xx`.
- Not retried: `http_4xx` (including upstream HTTP 429), `invalid_body`, `rate_limited`,
  `budget_exceeded`.
- Backoff is full jitter: `rand() * min(maxBackoffMs, baseBackoffMs * 2^k)`, where `k = 0` for the
  first retry.
- A retry is skipped if its backoff would reach the budget deadline. In that case the last
  retryable error is thrown, not `budget_exceeded`. `budget_exceeded` is thrown only when the
  budget runs out before any attempt has failed.
- **Not implemented:** `Retry-After` is ignored on every status code. An upstream 429 is an
  `http_4xx` and is not retried. Tracking issue: not yet filed.

### Rate limits (process-wide, per provider)

- **Token bucket.** Every attempt, including retries, takes one token. An empty bucket throws
  `rate_limited` immediately. It does not wait.
- **Concurrency semaphore.** At most `maxConcurrency` requests are in flight per provider. A caller
  over the limit waits for a slot until its budget deadline. This is the only queuing.

| Provider  | Burst | Sustained | Concurrency | Public limit (approx.) |
|-----------|-------|-----------|-------------|------------------------|
| CoinGecko | 3     | 5/min     | 2           | 5–15/min free tier     |
| Horizon   | 10    | 30/min    | 4           | 3600/hr per IP         |
| DeFiLlama | 10    | 120/min   | 4           | ~500/min               |

`rate_limited` is a local bucket rejection only. It is not an upstream 429.

### Caching

- Caching applies only when `cacheKey` and `ttlMs > 0` are set and a cache was passed to the
  constructor.
- Key: `provider:<name>:<cacheKey>`. The stored value is the parsed JSON plus its write time.
- A stored value is served only if its age is below `ttlMs`, re-checked on every read.
- Stored TTL is `ceil(ttlMs / 1000)` seconds, minimum 1.
- Cache read or write errors increment `stats.cacheErrors`. A read error falls through to upstream.
- `stats` exposes `cacheHits`, `cacheMisses`, `cacheErrors`, `upstreamRequests`, `retries` and
  `rateLimited`. `cacheHitRatio` is `cacheHits / (cacheHits + cacheMisses)`.

### Errors

Every failure from `getJson` is a `ProviderHttpError`:

- `provider`: provider name.
- `kind`: one of `timeout | network | http_4xx | http_5xx | rate_limited | budget_exceeded | invalid_body`.
- `status`: HTTP status, when a response was received.
- `attempts`: attempts actually sent.
- `retryable`: getter; `true` for `timeout`, `network` and `http_5xx`.

Message format: `[provider] kind: message`.

## Public surface

- `ProviderHttpClient(config, cache?, transport?, rand?)`. `transport` and `rand` are test seams.
- `getJson<T>(url, { cacheKey?, ttlMs?, budgetMs, headers? })`.
- `stats`, `cacheHitRatio`.
- `PROVIDER_DEFAULTS`: keys `coingecko`, `horizon`, `defillama`.
- `ProviderConfig`, `ProviderErrorKind`, `ProviderHttpError`, `backoffDelayMs`.
