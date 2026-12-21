import { CoverageTypeName } from "../../common/coverage-type.map";
import {
  KNOWN_ADAPTERS,
  LoadedOracleConfig,
  OracleConfigFile,
  ResolvedFeed,
  TRUST_MODES,
  TrustMode,
  loadOracleConfig,
  resolveFeeds,
} from "./oracle-feed-config";

export type IssueSeverity = "error" | "warning";

export interface OracleConfigIssue {
  severity: IssueSeverity;
  code: string;
  /** Feed id, or `feeds[i]` when the id is the problem, or `(config)`. */
  feed: string;
  /** Position of the entry in the resolved `feeds` array; absent for config-wide issues. */
  index?: number;
  /** Config path of the failing field relative to the feed entry, e.g. `quorum.minSources` or `sources[1].adapter`. */
  field: string;
  message: string;
}

/** Feed-entry field each issue code is about. Source-level issues override it with the source's index. */
const FIELD_BY_CODE: Record<string, string> = {
  NO_FEEDS: "feeds",
  DUPLICATE_FEED_ID: "id",
  UNKNOWN_COVERAGE_TYPE: "coverageType",
  MISSING_TRUST_MODE: "trustMode",
  UNKNOWN_TRUST_MODE: "trustMode",
  DUPLICATE_SOURCE_ID: "sources.id",
  UNKNOWN_ADAPTER: "sources.adapter",
  MOCK_SOURCE_ON_MAINNET: "sources.adapter",
  NO_ENABLED_SOURCES: "sources",
  SHARED_OPERATOR: "sources.operator",
  QUORUM_TOO_SMALL: "quorum.minSources",
  QUORUM_EXCEEDS_INDEPENDENT_SOURCES: "quorum.minSources",
  NO_QUORUM_HEADROOM: "quorum.minSources",
  DEVIATION_OUT_OF_RANGE: "quorum.maxDeviationBps",
  TRUST_MODE_QUORUM_CONFLICT: "trustMode",
  SINGLE_SOURCE_ON_MAINNET: "trustMode",
  SINGLE_SOURCE: "trustMode",
  UNUSED_SOURCES: "trustMode",
  QUORUM_MODE_WITHOUT_QUORUM: "quorum.minSources",
  MINORITY_QUORUM: "quorum.minSources",
  MISSING_SOURCE_WEIGHT: "sources.weight",
  OPERATOR_CONTROLS_QUORUM: "sources.weight",
  POLL_INTERVAL_TOO_SHORT: "pollIntervalMs",
  FRESHNESS_SHORTER_THAN_POLL: "freshnessWindowMs",
  FRESHNESS_WINDOW_TIGHT: "freshnessWindowMs",
  PUBLISH_INTERVAL_NEGATIVE: "publish.minIntervalMs",
  PUBLISH_INTERVAL_EXCEEDS_FRESHNESS: "publish.minIntervalMs",
};

/** Where an issue is, for operators: `feeds[2] feed "btc-usd", field quorum.minSources`. */
export function describeIssueLocation(issue: OracleConfigIssue): string {
  const entry = issue.index === undefined ? "" : `feeds[${issue.index}]`;
  const name = issue.feed.startsWith("feeds[") || issue.feed === "(config)" ? "" : `feed "${issue.feed}"`;
  const where = [entry, name].filter(Boolean).join(" ") || issue.feed;
  return `${where}, field ${issue.field}`;
}

export interface OracleConfigReport {
  feedCount: number;
  errors: OracleConfigIssue[];
  warnings: OracleConfigIssue[];
}

export interface ValidationContext {
  network: string;
  /** Adapter names this build can poll. */
  knownAdapters?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

/** Below this, upstream API rate limits are at risk and scheduler jitter dominates. */
export const MIN_POLL_INTERVAL_MS = 1_000;

/**
 * Process-wide cache of the parsed feed config.
 *
 * The config file is read and parsed once — at startup, by
 * `assertOracleConfigAtStartup` — and every later caller (request handlers
 * included) reuses the parsed result, so serving a request never touches the
 * filesystem. A config change therefore requires a process restart.
 */
let cachedConfig: LoadedOracleConfig | undefined;

/** Stores the parsed config for the lifetime of the process. */
export function primeOracleConfigCache(loaded: LoadedOracleConfig): LoadedOracleConfig {
  cachedConfig = loaded;
  return loaded;
}

/** Drops the cached config; the next accessor call re-reads the source. */
export function resetOracleConfigCache(): void {
  cachedConfig = undefined;
}

/**
 * Returns the parsed feed config, loading it on first use only. Callers on the
 * request path get the cached value and never read the filesystem. A config
 * change requires a restart.
 */
export function getOracleConfig(env: NodeJS.ProcessEnv = process.env): LoadedOracleConfig {
  if (!cachedConfig) cachedConfig = loadOracleConfig(env);
  return cachedConfig;
}

/** Distinct operators among enabled sources; same-operator sources are one source for quorum. */
export function independentSourceCount(feed: ResolvedFeed): number {
  return new Set(feed.sources.filter((s) => s.enabled).map((s) => s.operator)).size;
}

/**
 * Rejects oracle feed and quorum configurations that cannot work or are
 * unsafe, so they fail at startup or in CI instead of degrading silently at
 * runtime. Errors block startup; warnings are logged (and block startup in
 * strict mode).
 */
export function validateOracleConfig(
  config: OracleConfigFile,
  context: ValidationContext
): OracleConfigReport {
  const issues: OracleConfigIssue[] = [];
  const add = (severity: IssueSeverity, code: string, feed: string, message: string) =>
    issues.push({ severity, code, feed, field: FIELD_BY_CODE[code] ?? code, message });

  const knownAdapters = new Set(context.knownAdapters ?? KNOWN_ADAPTERS);
  const coverageTypes = new Set<string>(Object.values(CoverageTypeName));
  const mainnet = context.network.trim().toLowerCase() === "mainnet";
  const feeds = resolveFeeds(config, context.env ?? {});

  if (feeds.length === 0) {
    add("error", "NO_FEEDS", "(config)", "No oracle feeds are configured");
  }

  const seenFeedIds = new Set<string>();
  feeds.forEach((feed, index) => {
    const label = feed.id || `feeds[${index}]`;
    const addFeed = (severity: IssueSeverity, code: string, message: string, field?: string) =>
      issues.push({ severity, code, feed: label, index, field: field ?? FIELD_BY_CODE[code] ?? code, message });
    if (feed.id && seenFeedIds.has(feed.id)) {
      addFeed("error", "DUPLICATE_FEED_ID", `Feed id "${feed.id}" is defined more than once`);
    }
    if (feed.id) seenFeedIds.add(feed.id);

    if (!coverageTypes.has(feed.coverageType)) {
      addFeed(
        "error",
        "UNKNOWN_COVERAGE_TYPE",
        `coverageType "${feed.coverageType}" is not one of ${[...coverageTypes].join(", ")}`
      );
    }

    // ── Trust mode ────────────────────────────────────────────────────────
    let trustMode: TrustMode | undefined;
    if (feed.trustMode === undefined || feed.trustMode === "") {
      addFeed(
        "error",
        "MISSING_TRUST_MODE",
        `No trustMode set on the feed or in defaults; choose one of ${TRUST_MODES.join(", ")}`
      );
    } else if (!(TRUST_MODES as readonly string[]).includes(feed.trustMode)) {
      addFeed(
        "error",
        "UNKNOWN_TRUST_MODE",
        `trustMode "${feed.trustMode}" is not one of ${TRUST_MODES.join(", ")}`
      );
    } else {
      trustMode = feed.trustMode as TrustMode;
    }

    // ── Sources ───────────────────────────────────────────────────────────
    const seenSourceIds = new Set<string>();
    feed.sources.forEach((source, sourceIndex) => {
      const sourceField = (name: string) => `sources[${sourceIndex}].${name}`;
      if (seenSourceIds.has(source.id)) {
        addFeed("error", "DUPLICATE_SOURCE_ID", `Source id "${source.id}" appears more than once`, sourceField("id"));
      }
      seenSourceIds.add(source.id);

      if (!knownAdapters.has(source.adapter)) {
        addFeed(
          "error",
          "UNKNOWN_ADAPTER",
          `Source "${source.id}" uses adapter "${source.adapter}", which this build cannot poll (known: ${[...knownAdapters].join(", ")})`,
          sourceField("adapter")
        );
      }
      if (source.enabled && source.adapter === "mock" && mainnet && feed.settlesClaims) {
        addFeed(
          "error",
          "MOCK_SOURCE_ON_MAINNET",
          `Source "${source.id}" returns synthetic data and cannot settle claims on mainnet`,
          sourceField("adapter")
        );
      }
    });

    const enabled = feed.sources.filter((s) => s.enabled);
    const independent = independentSourceCount(feed);
    if (enabled.length === 0) {
      addFeed("error", "NO_ENABLED_SOURCES", "Feed has no enabled sources");
    }

    const operators = new Map<string, string[]>();
    for (const source of enabled) {
      operators.set(source.operator, [...(operators.get(source.operator) ?? []), source.id]);
    }
    for (const [operator, ids] of operators) {
      if (ids.length > 1) {
        addFeed(
          "warning",
          "SHARED_OPERATOR",
          `Sources ${ids.join(", ")} share operator "${operator}" and count as one independent source`
        );
      }
    }

    // ── Quorum ────────────────────────────────────────────────────────────
    if (feed.minSources < 1) {
      addFeed("error", "QUORUM_TOO_SMALL", `quorum.minSources must be at least 1 (got ${feed.minSources})`);
    } else if (feed.minSources > independent && enabled.length > 0) {
      addFeed(
        "error",
        "QUORUM_EXCEEDS_INDEPENDENT_SOURCES",
        `quorum.minSources is ${feed.minSources} but only ${independent} independent source(s) are enabled, so quorum can never be reached`
      );
    } else if (feed.minSources > 1 && feed.minSources === independent) {
      addFeed(
        "warning",
        "NO_QUORUM_HEADROOM",
        `quorum.minSources equals the ${independent} independent sources; one source outage stalls the feed`
      );
    }

    if (feed.maxDeviationBps <= 0 || feed.maxDeviationBps > 10_000) {
      addFeed(
        "error",
        "DEVIATION_OUT_OF_RANGE",
        `quorum.maxDeviationBps must be between 1 and 10000 (got ${feed.maxDeviationBps})`
      );
    }

    if (trustMode === "single_source") {
      if (feed.minSources > 1) {
        addFeed(
          "error",
          "TRUST_MODE_QUORUM_CONFLICT",
          `trustMode single_source cannot satisfy quorum.minSources ${feed.minSources}`
        );
      }
      if (mainnet && feed.settlesClaims) {
        addFeed(
          "error",
          "SINGLE_SOURCE_ON_MAINNET",
          "A single-source feed cannot settle claims on mainnet; use median_quorum or weighted_quorum with at least 2 independent sources"
        );
      } else if (feed.settlesClaims) {
        addFeed("warning", "SINGLE_SOURCE", "Feed trusts one source with no corroboration");
      }
      if (enabled.length > 1) {
        addFeed(
          "warning",
          "UNUSED_SOURCES",
          `trustMode single_source uses only the first of ${enabled.length} enabled sources`
        );
      }
    }

    if (trustMode === "median_quorum" || trustMode === "weighted_quorum") {
      if (feed.minSources < 2) {
        addFeed(
          "error",
          "QUORUM_MODE_WITHOUT_QUORUM",
          `trustMode ${trustMode} needs quorum.minSources of at least 2 (got ${feed.minSources})`
        );
      } else if (feed.minSources * 2 <= independent) {
        addFeed(
          "warning",
          "MINORITY_QUORUM",
          `quorum.minSources ${feed.minSources} is not a majority of ${independent} independent sources; two disjoint groups could each reach quorum`
        );
      }
    }

    if (trustMode === "weighted_quorum") {
      const weights = enabled.map((s) => s.weight);
      if (weights.some((w) => w === undefined || !(w > 0))) {
        addFeed(
          "error",
          "MISSING_SOURCE_WEIGHT",
          "trustMode weighted_quorum needs a positive weight on every enabled source"
        );
      } else {
        const total = weights.reduce((sum: number, w) => sum + (w as number), 0);
        const byOperator = new Map<string, number>();
        for (const source of enabled) {
          byOperator.set(source.operator, (byOperator.get(source.operator) ?? 0) + (source.weight as number));
        }
        for (const [operator, weight] of byOperator) {
          if (weight / total > 0.5) {
            addFeed(
              "error",
              "OPERATOR_CONTROLS_QUORUM",
              `Operator "${operator}" holds ${Math.round((weight / total) * 100)}% of the weight and can decide the reading alone`
            );
          }
        }
      }
    }

    // ── Timing ────────────────────────────────────────────────────────────
    if (feed.pollIntervalMs < MIN_POLL_INTERVAL_MS) {
      addFeed(
        "error",
        "POLL_INTERVAL_TOO_SHORT",
        `pollIntervalMs must be at least ${MIN_POLL_INTERVAL_MS} (got ${feed.pollIntervalMs})`
      );
    }
    if (feed.freshnessWindowMs < feed.pollIntervalMs) {
      addFeed(
        "error",
        "FRESHNESS_SHORTER_THAN_POLL",
        `freshnessWindowMs (${feed.freshnessWindowMs}) is shorter than pollIntervalMs (${feed.pollIntervalMs}); every reading would be stale before the next poll`
      );
    } else if (feed.freshnessWindowMs < feed.pollIntervalMs * 2) {
      addFeed(
        "warning",
        "FRESHNESS_WINDOW_TIGHT",
        `freshnessWindowMs (${feed.freshnessWindowMs}) is under two poll intervals; one slow or missed poll makes the feed stale`
      );
    }
    if (feed.publishMinIntervalMs < 0) {
      addFeed("error", "PUBLISH_INTERVAL_NEGATIVE", "publish.minIntervalMs cannot be negative");
    } else if (feed.publishMinIntervalMs > feed.freshnessWindowMs && feed.publishMode === "on_change") {
      addFeed(
        "warning",
        "PUBLISH_INTERVAL_EXCEEDS_FRESHNESS",
        `publish.minIntervalMs (${feed.publishMinIntervalMs}) exceeds freshnessWindowMs (${feed.freshnessWindowMs}); the on-chain reading can age past the freshness window between publishes`
      );
    }
  });

  return {
    feedCount: feeds.length,
    errors: issues.filter((i) => i.severity === "error"),
    warnings: issues.filter((i) => i.severity === "warning"),
  };
}

export function formatReport(report: OracleConfigReport, origin: string): string {
  const lines = [
    `Oracle feed config (${origin}): ${report.feedCount} feed(s), ${report.errors.length} error(s), ${report.warnings.length} warning(s)`,
  ];
  for (const issue of [...report.errors, ...report.warnings]) {
    lines.push(`  ${issue.severity}: ${issue.code} [${describeIssueLocation(issue)}] ${issue.message}`);
  }
  return lines.join("\n");
}
