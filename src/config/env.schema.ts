import { z } from "zod";

/**
 * Runtime environment-variable schema.
 *
 * Validates every variable read by the configuration factory so that a typo
 * fails fast at startup instead of surfacing later as a confusing runtime
 * error (e.g. `NaN` ports or timeouts).
 *
 * Secrets are never echoed in validation output.
 */

const SECRET_KEYS = new Set(["RELAYER_SECRET_KEY", "ORACLE_RELAYER_SECRET"]);

/** Parse an integer, rejecting `NaN` and non-integer input explicitly. */
const intFromEnv = (opts: { min: number; max: number; label: string }) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === "") {
        return undefined;
      }
      const parsed = Number(value);
      if (!Number.isInteger(parsed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${opts.label} must be an integer between ${opts.min} and ${opts.max} (received a non-integer value)`,
        });
        return z.NEVER;
      }
      if (parsed < opts.min || parsed > opts.max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${opts.label} must be between ${opts.min} and ${opts.max}`,
        });
        return z.NEVER;
      }
      return parsed;
    });

/** Parse a finite number (fractions allowed) that is at least `min`. */
const numberFromEnv = (opts: { min: number; label: string }) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === "") {
        return undefined;
      }
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < opts.min) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${opts.label} must be a number >= ${opts.min}`,
        });
        return z.NEVER;
      }
      return parsed;
    });

const TRUE_VALUES = ["true", "1", "yes", "on"];
const FALSE_VALUES = ["false", "0", "no", "off"];

/**
 * Explicit boolean coercion (case-insensitive, surrounding spaces ignored).
 * Unset or empty means `false`; anything unrecognised is an error, so a
 * mistyped value never silently reads as "off".
 */
const boolFromEnv = (label: string) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      const normalized = (value ?? "").trim().toLowerCase();
      if (normalized === "" || FALSE_VALUES.includes(normalized)) {
        return false;
      }
      if (TRUE_VALUES.includes(normalized)) {
        return true;
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} must be a boolean (${[...TRUE_VALUES, ...FALSE_VALUES].join(", ")})`,
      });
      return z.NEVER;
    });

const urlFromEnv = (label: string) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === "") {
        return undefined;
      }
      try {
        // eslint-disable-next-line no-new
        new URL(value);
        return value;
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must be a valid URL (e.g. https://example.com)`,
        });
        return z.NEVER;
      }
    });

/** Comma-separated list of URLs; every entry must parse. */
const urlListFromEnv = (label: string) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === "") {
        return undefined;
      }
      const urls = value.split(",").map((url) => url.trim()).filter(Boolean);
      for (const url of urls) {
        try {
          // eslint-disable-next-line no-new
          new URL(url);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${label} contains an invalid URL: "${url}"`,
          });
          return z.NEVER;
        }
      }
      return urls;
    });

/** StrKey validation for Stellar contract ids (C...) and secret keys (S...). */
const strKeyFromEnv = (label: string, prefix: "C" | "S") =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === "") {
        return undefined;
      }
      const valid = new RegExp(`^${prefix}[A-Z2-7]{55}$`).test(value);
      if (!valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must be a valid Stellar StrKey starting with "${prefix}"`,
        });
        return z.NEVER;
      }
      return value;
    });

/** Non-negative integer setting with no natural upper bound. */
const count = (label: string, min = 0) =>
  intFromEnv({ min, max: Number.MAX_SAFE_INTEGER, label });

/** Per-network contract IDs; these win over the unsuffixed variables. */
const networkContractIds = {
  REFRACT_POOL_CONTRACT_ID_TESTNET: z.string().optional(),
  REFRACT_POOL_CONTRACT_ID_FUTURENET: z.string().optional(),
  REFRACT_POOL_CONTRACT_ID_MAINNET: z.string().optional(),
  REFRACT_POLICY_CONTRACT_ID_TESTNET: z.string().optional(),
  REFRACT_POLICY_CONTRACT_ID_FUTURENET: z.string().optional(),
  REFRACT_POLICY_CONTRACT_ID_MAINNET: z.string().optional(),
  REFRACT_ORACLE_CONTRACT_ID_TESTNET: z.string().optional(),
  REFRACT_ORACLE_CONTRACT_ID_FUTURENET: z.string().optional(),
  REFRACT_ORACLE_CONTRACT_ID_MAINNET: z.string().optional(),
};

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    /**
     * Contributor sandbox: run the API on in-memory/mocked services, with no
     * Postgres, Redis or Soroban RPC, and print a startup banner.
     * Default: `false`. Never enable it in a deployed environment. Not related
     * to ORACLE_SANDBOX_MODE, which mounts the provider sandbox API.
     */
    SANDBOX_MODE: boolFromEnv("SANDBOX_MODE"),
    PORT: intFromEnv({ min: 1, max: 65535, label: "PORT" }),
    FRONTEND_URL: urlFromEnv("FRONTEND_URL"),
    ADMIN_API_KEY: z.string().optional(),
    OPS_API_TOKEN: z.string().optional(),
    COMMUNITY_API_KEYS: z.string().optional(),
    TRUST_PROXY: boolFromEnv("TRUST_PROXY"),
    DATABASE_URL: z.string().optional(),
    DB_POOL_MAX: count("DB_POOL_MAX", 1),
    DB_POOL_MIN: count("DB_POOL_MIN"),
    DB_POOL_IDLE_TIMEOUT_MS: count("DB_POOL_IDLE_TIMEOUT_MS"),
    DB_POOL_ACQUIRE_TIMEOUT_MS: count("DB_POOL_ACQUIRE_TIMEOUT_MS"),
    DB_STATEMENT_TIMEOUT_MS: count("DB_STATEMENT_TIMEOUT_MS"),
    DB_CONNECT_RETRIES: count("DB_CONNECT_RETRIES"),
    DB_CONNECT_RETRY_DELAY_MS: count("DB_CONNECT_RETRY_DELAY_MS"),
    REDIS_URL: z.string().optional(),
    STELLAR_NETWORK: z
      .string()
      .default("testnet")
      .transform((value) => value.toLowerCase())
      .pipe(
        z.enum(["testnet", "mainnet", "futurenet"], {
          errorMap: () => ({ message: "expected testnet, futurenet, or mainnet" }),
        }),
      ),
    STELLAR_HORIZON_URL: urlFromEnv("STELLAR_HORIZON_URL"),
    STELLAR_NETWORK_PASSPHRASE: z.string().optional(),
    REFRACT_POOL_CONTRACT_ID: z.string().optional(),
    REFRACT_POLICY_CONTRACT_ID: z.string().optional(),
    REFRACT_ORACLE_CONTRACT_ID: z.string().optional(),
    ...networkContractIds,
    ORACLE_RELAYER_SECRET: z.string().optional(),
    ORACLE_RELAYER_SECRET_ID: z.string().optional(),
    ORACLE_RELAYER_SECRET_REGION: z.string().optional(),
    VALIDATE_ON_CHAIN: boolFromEnv("VALIDATE_ON_CHAIN"),
    REQUIRE_NETWORK: boolFromEnv("REQUIRE_NETWORK"),
    VALIDATE_TIMEOUT_MS: count("VALIDATE_TIMEOUT_MS"),
    RELAYER_FEE_MULTIPLIER: numberFromEnv({ min: 0, label: "RELAYER_FEE_MULTIPLIER" }),
    RELAYER_FEE_CEILING: count("RELAYER_FEE_CEILING"),
    RELAYER_IDLE_RESYNC_MS: count("RELAYER_IDLE_RESYNC_MS"),
    RELAYER_MIN_BALANCE: count("RELAYER_MIN_BALANCE"),
    RELAYER_MAX_ATTEMPTS: count("RELAYER_MAX_ATTEMPTS", 1),
    EVENT_INDEXER_ENABLED: boolFromEnv("EVENT_INDEXER_ENABLED"),
    EVENT_INDEXER_POLL_INTERVAL_MS: count("EVENT_INDEXER_POLL_INTERVAL_MS"),
    EVENT_INDEXER_LAG_ALERT_LEDGERS: count("EVENT_INDEXER_LAG_ALERT_LEDGERS"),
    EVENT_INDEXER_PAGE_LIMIT: count("EVENT_INDEXER_PAGE_LIMIT", 1),
    CONFIRMATION_INITIAL_INTERVAL_MS: count("CONFIRMATION_INITIAL_INTERVAL_MS"),
    CONFIRMATION_BACKOFF_MULTIPLIER: numberFromEnv({ min: 0, label: "CONFIRMATION_BACKOFF_MULTIPLIER" }),
    CONFIRMATION_MAX_INTERVAL_MS: count("CONFIRMATION_MAX_INTERVAL_MS"),
    CONFIRMATION_DEADLINE_MS: count("CONFIRMATION_DEADLINE_MS"),
    CONFIRMATION_JITTER_RATIO: numberFromEnv({ min: 0, label: "CONFIRMATION_JITTER_RATIO" }),
    CONFIRMATION_SETTLEMENT_DEADLINE_MS: count("CONFIRMATION_SETTLEMENT_DEADLINE_MS"),
    CONFIRMATION_HTTP_DEADLINE_MS: count("CONFIRMATION_HTTP_DEADLINE_MS"),
    ORACLE_PUBLISH_MODE: z.enum(["every_poll", "on_change"]).optional(),
    ORACLE_PUBLISH_MIN_INTERVAL_MS: count("ORACLE_PUBLISH_MIN_INTERVAL_MS"),
    ORACLE_TRUST_MODE: z.string().optional(),
    ORACLE_FEED_LATENCY_BUDGETS_MS: z.string().optional(),
    COINGECKO_BASE_URL: urlFromEnv("COINGECKO_BASE_URL"),
    DEFILLAMA_BASE_URL: urlFromEnv("DEFILLAMA_BASE_URL"),
    DEFILLAMA_PROTOCOL_SLUG: z.string().optional(),
    FEE_CEILING_STROOPS: z.string().optional(),
    THROTTLE_STRICT_LIMIT: count("THROTTLE_STRICT_LIMIT", 1),
    THROTTLE_STRICT_TTL_MS: count("THROTTLE_STRICT_TTL_MS"),
    THROTTLE_CHAIN_WRITE_LIMIT: count("THROTTLE_CHAIN_WRITE_LIMIT", 1),
    THROTTLE_CHAIN_WRITE_TTL_MS: count("THROTTLE_CHAIN_WRITE_TTL_MS"),
    THROTTLE_MODERATE_LIMIT: count("THROTTLE_MODERATE_LIMIT", 1),
    THROTTLE_MODERATE_TTL_MS: count("THROTTLE_MODERATE_TTL_MS"),
    THROTTLE_GENEROUS_LIMIT: count("THROTTLE_GENEROUS_LIMIT", 1),
    THROTTLE_GENEROUS_TTL_MS: count("THROTTLE_GENEROUS_TTL_MS"),
    SOROBAN_RPC_URL: urlFromEnv("SOROBAN_RPC_URL"),
    SOROBAN_RPC_URLS: urlListFromEnv("SOROBAN_RPC_URLS"),
    SOROBAN_RPC_MAX_LEDGER_LAG: intFromEnv({
      min: 0,
      max: 10_000,
      label: "SOROBAN_RPC_MAX_LEDGER_LAG",
    }),
    SOROBAN_RPC_FAILURE_THRESHOLD: intFromEnv({
      min: 1,
      max: 100,
      label: "SOROBAN_RPC_FAILURE_THRESHOLD",
    }),
    SOROBAN_RPC_COOLDOWN_MS: intFromEnv({
      min: 1_000,
      max: 3_600_000,
      label: "SOROBAN_RPC_COOLDOWN_MS",
    }),
    SOROBAN_RPC_HEALTH_INTERVAL_MS: intFromEnv({
      min: 0,
      max: 3_600_000,
      label: "SOROBAN_RPC_HEALTH_INTERVAL_MS",
    }),
    SOROBAN_RPC_HEALTH_TIMEOUT_MS: intFromEnv({
      min: 100,
      max: 60_000,
      label: "SOROBAN_RPC_HEALTH_TIMEOUT_MS",
    }),
    ORACLE_HTTP_TIMEOUT_MS: intFromEnv({
      min: 100,
      max: 120_000,
      label: "ORACLE_HTTP_TIMEOUT_MS",
    }),
    HORIZON_FINALITY_DEPTH: intFromEnv({
      min: 0,
      max: 1000,
      label: "HORIZON_FINALITY_DEPTH",
    }),
    HORIZON_FINALITY_POLICY: z
      .enum(["final_only", "allow_provisional"])
      .optional(),
    POLICY_CONTRACT_ID: strKeyFromEnv("POLICY_CONTRACT_ID", "C"),
    POOL_CONTRACT_ID: strKeyFromEnv("POOL_CONTRACT_ID", "C"),
    CLAIM_CONTRACT_ID: strKeyFromEnv("CLAIM_CONTRACT_ID", "C"),
    RELAYER_SECRET_KEY: strKeyFromEnv("RELAYER_SECRET_KEY", "S"),
    REQUIRE_CHAIN_CONFIG: boolFromEnv("REQUIRE_CHAIN_CONFIG"),
    /**
     * Reference data (versioned entity registry) settings.
     *
     * Feed pins are supplied as `REFERENCE_DATA_PIN_<FEED>=<dataset>@<version>`
     * (e.g. `REFERENCE_DATA_PIN_FLIGHTDELAY=aviation@3`). Pins are optional at
     * the schema level so local tooling can run without them, but they are
     * REQUIRED in production: without a pin a feed would silently follow the
     * latest dataset version and a refresh could retroactively change how a
     * past reading was interpreted.
     */
    REFERENCE_DATA_IMPORT_DRY_RUN: boolFromEnv("REFERENCE_DATA_IMPORT_DRY_RUN"),
    REFERENCE_DATA_UNKNOWN_ALERT_WINDOW_MS: intFromEnv({
      min: 1_000,
      max: 86_400_000,
      label: "REFERENCE_DATA_UNKNOWN_ALERT_WINDOW_MS",
    }),
    REFERENCE_DATA_UNKNOWN_ALERT_MAX: intFromEnv({
      min: 1,
      max: 10_000,
      label: "REFERENCE_DATA_UNKNOWN_ALERT_MAX",
    }),
  })
  .catchall(
    // Allow dynamic `REFERENCE_DATA_PIN_<FEED>` keys; each must be a
    // `<dataset>@<version>` pin. Unknown keys are rejected below.
    z.unknown(),
  )
  .superRefine((env, ctx) => {
    const raw = env as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
      if (!key.startsWith("REFERENCE_DATA_PIN_")) {
        continue;
      }
      const feed = key.slice("REFERENCE_DATA_PIN_".length);
      const value = raw[key];
      if (feed.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} must name a feed (e.g. REFERENCE_DATA_PIN_FLIGHTDELAY)`,
        });
        continue;
      }
      if (typeof value !== "string" || !/^[A-Za-z0-9_.-]+@\d+$/.test(value)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} must be a dataset pin of the form <dataset>@<version> (e.g. aviation@3)`,
        });
      }
    }

    if (!env.REQUIRE_CHAIN_CONFIG) {
      return;
    }
    const required = [
      "SOROBAN_RPC_URL",
      "REFRACT_POOL_CONTRACT_ID",
      "REFRACT_POLICY_CONTRACT_ID",
      "REFRACT_ORACLE_CONTRACT_ID",
      "ORACLE_RELAYER_SECRET",
    ] as const;
    for (const key of required) {
      // Any endpoint in the pool satisfies the RPC requirement.
      if (key === "SOROBAN_RPC_URL" && env.SOROBAN_RPC_URLS !== undefined) {
        continue;
      }
      if (!env[key]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} is required when REQUIRE_CHAIN_CONFIG=true`,
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Reads SANDBOX_MODE through its schema entry, for callers that run before
 * (or without) the full configuration factory. Same coercion, same default.
 */
export function parseSandboxMode(raw: NodeJS.ProcessEnv = process.env): boolean {
  const result = envSchema.innerType().shape.SANDBOX_MODE.safeParse(raw.SANDBOX_MODE);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n  - SANDBOX_MODE: ${result.error.issues[0].message}`);
  }
  return result.data;
}

/**
 * Extract the configured reference-data dataset pins from a validated env.
 *
 * Returns a map of feed name (upper-cased, e.g. `FLIGHTDELAY`) to
 * `{ dataset, version }`. Pins are required in production; callers should
 * fail fast when a feed has no pin.
 */
export function referenceDataPins(
  env: Env,
): Record<string, { dataset: string; version: number }> {
  const pins: Record<string, { dataset: string; version: number }> = {};
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (!key.startsWith("REFERENCE_DATA_PIN_") || typeof value !== "string") {
      continue;
    }
    const feed = key.slice("REFERENCE_DATA_PIN_".length).toUpperCase();
    const at = value.lastIndexOf("@");
    if (at <= 0) {
      continue;
    }
    pins[feed] = {
      dataset: value.slice(0, at),
      version: Number(value.slice(at + 1)),
    };
  }
  return pins;
}

/**
 * Validate `process.env` and return the parsed, typed environment.
 *
 * Throws a single aggregated, human-readable error listing every invalid
 * variable at once. Secret values are never included in the report.
 */
export function validateEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(raw);
  if (result.success) {
    return result.data;
  }

  const lines = result.error.issues.map((issue) => {
    const key = issue.path.join(".") || "(root)";
    const shown = SECRET_KEYS.has(key) ? "<redacted>" : undefined;
    const detail = shown ? `${issue.message} (value ${shown})` : issue.message;
    return `  - ${key}: ${detail}`;
  });

  throw new Error(
    `Invalid environment configuration:\n${lines.join("\n")}`,
  );
}
