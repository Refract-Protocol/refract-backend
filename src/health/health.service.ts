import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CacheService } from "../cache/cache.service";
import { AppConfig } from "../config/configuration";
import { DbService } from "../db/db.service";
import { OracleControlRegistry } from "../oracle/admin/oracle-control.registry";
import { OracleTrustService } from "../oracle/oracle-trust.service";
import { SorobanRpcService } from "../stellar/soroban-rpc.service";

// Resolved at runtime: dist/health and src/health both sit two levels below package.json,
// and the Dockerfile copies it into the image. A TS import would break rootDir: src.
const APP_VERSION: string = require("../../package.json").version;

const DB_CHECK_TTL_MS = 3_000;

const DB_PROBE_TTL_MS = 5_000;
const DB_PROBE_FAILURE_TTL_MS = 500;

@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);
  private dbCheckCache?: { value: boolean; expiresAt: number };
  private dbCheckInFlight?: Promise<boolean>;
  private dbProbeCache: { result: boolean; expiresAt: number } | null = null;
  private dbProbeInFlight: Promise<boolean> | null = null;

  constructor(
    @Optional() private readonly oracleTrust?: OracleTrustService,
    @Optional() private readonly rpcService?: SorobanRpcService,
    @Optional() private readonly dbService?: DbService,
    @Optional() private readonly database?: DbService,
    @Optional() private readonly cache?: CacheService,
    @Optional() private readonly configService?: ConfigService<AppConfig, true>,
  ) {}

  getLiveness(): { status: "ok"; version: string } {
    return { status: "ok", version: APP_VERSION };
  }

  async getReadiness(forceRefresh = false): Promise<{
    ready: boolean;
    status: "ready" | "degraded" | "not_ready";
    /** Names the active operator pause(s) when the oracle is paused; null otherwise. */
    reason: string | null;
    checks: {
      sourcesReachable: boolean;
      quorumSatisfiable: boolean;
      rpcHealthy: boolean;
      evidenceStoreWritable: boolean;
      publisherConfigured: boolean;
    };
    /** Per-dependency results keyed by dependency name. */
    dependencyChecks: Record<string, DependencyCheck>;
    trustMode: string;
    feeds: ReturnType<OracleTrustService["readiness"]>["feeds"];
    dependencies: { postgres: boolean; redis: boolean };
  }> {
    const feedReadiness = this.oracleTrust?.readiness();
    const infrastructure = await this.getInfrastructureReadiness(forceRefresh);
    const [postgres, redis] = await Promise.all([
this.checkDatabase(),
      this.getPostgresAvailability(forceRefresh),
      this.cache ? this.cache.ping() : Promise.resolve(false),
    ]);
    const checks = {
      sourcesReachable: feedReadiness?.sourcesReachable ?? false,
      quorumSatisfiable: feedReadiness?.quorumSatisfiable ?? false,
      ...infrastructure.checks,
    };
    const dependencyChecks: Record<string, DependencyCheck> = {
      postgres: toDependencyCheck(postgres, "Postgres is unavailable"),
      redis: toDependencyCheck(redis, "Redis ping failed"),
      rpc: toDependencyCheck(infrastructure.checks.rpcHealthy, infrastructure.errors.rpc),
      evidenceStore: toDependencyCheck(
        infrastructure.checks.evidenceStoreWritable,
        infrastructure.errors.evidenceStore,
      ),
      publisher: toDependencyCheck(
        infrastructure.checks.publisherConfigured,
        "Publisher is not configured",
      ),
      sources: toDependencyCheck(checks.sourcesReachable, "Oracle sources are unreachable"),
      quorum: toDependencyCheck(checks.quorumSatisfiable, "Oracle quorum is not satisfiable"),
    };
    const dependenciesOk = Object.values(checks).every(Boolean) && postgres && redis;
    const paused = this.controls?.listFeeds().filter((feed) => feed.pause?.paused) ?? [];
    const reason =
      paused.length > 0
        ? `Oracle paused: ${paused.map((feed) => `${feed.definition.id} (${feed.pause?.reason ?? "no reason given"})`).join("; ")}`
        : null;
    const ready = dependenciesOk && reason === null;
    return {
      ready,
      status: ready ? "ready" : dependenciesOk ? "degraded" : "not_ready",
      reason,
      checks,
      dependencyChecks,
      trustMode: feedReadiness?.trustMode ?? "strict",
      feeds: feedReadiness?.feeds ?? [],
      dependencies: { postgres, redis },
    };
  }

  async getInfrastructureReadiness(forceRefresh = false): Promise<{
    ready: boolean;
    checks: {
      rpcHealthy: boolean;
      evidenceStoreWritable: boolean;
      publisherConfigured: boolean;
    };
    errors: { rpc?: string; evidenceStore?: string };
  }> {
    const feedReadiness = this.oracleTrust?.readiness();
    const [rpcResult, evidenceStoreResult] = await Promise.all([
      this.checkRpc(),
      this.checkEvidenceStore(forceRefresh),
    ]);
    const checks = {
      rpcHealthy: rpcResult.ok,
      evidenceStoreWritable: evidenceStoreResult.ok,
      publisherConfigured: feedReadiness?.publisherConfigured ?? false,
    };
    const errors: { rpc?: string; evidenceStore?: string } = {};
    if (!rpcResult.ok) errors.rpc = rpcResult.error;
    if (!evidenceStoreResult.ok) errors.evidenceStore = evidenceStoreResult.error;
    return { ready: Object.values(checks).every(Boolean), checks, errors };
  }

  async getDetail(): Promise<Record<string, unknown>> {
    const readiness = await this.getReadiness();
    const { depth: deadLetterQueueDepth, warnings } = await this.getDeadLetterStatus();
    return {
      status: readiness.status,
      reason: readiness.reason,
      trustMode: readiness.trustMode,
      dependencies: {
        ...readiness.checks,
        postgres: await this.checkDatabase(),
        redis: this.cache ? this.cache.isConnected() : false,
      },
      feeds: readiness.feeds,
      deadLetterQueueDepth,
      warnings,
    };
  }

  /**
   * Counts rows in oracle_dead_letters awaiting replay and flags a warning
   * once the backlog exceeds the configured threshold. Returns depth -1
   * when no DB connection is available, so a reader can distinguish
   * "unknown" from "zero backlog" without a separate flag.
   */
  private async getDeadLetterStatus(): Promise<{ depth: number; warnings: string[] }> {
    const db = this.database ?? this.dbService;
    if (!db?.isAvailable()) return { depth: -1, warnings: [] };
    try {
      const { rows } = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM oracle_dead_letters WHERE replayed_at IS NULL`,
      );
      const depth = parseInt(rows[0]?.count ?? "0", 10);
      const threshold =
        this.configService?.get("oracleDeadLetterWarnThreshold", { infer: true }) ?? 50;
      const warnings =
        depth > threshold
          ? [`Oracle dead-letter backlog is ${depth} rows (warn threshold ${threshold}); run scripts/replay-oracle-dead-letters.ts`]
          : [];
      return { depth, warnings };
    } catch (error) {
      this.logger.warn(`Dead-letter depth probe failed: ${errorMessage(error)}`);
      return { depth: -1, warnings: [] };
    }
  }

/**
   * Caches a successful database availability check for a short window so
   * frequent liveness/readiness probes do not hit the database every time.
   * Failures are never cached, so the next probe re-checks immediately.
   */
  private async checkDatabase(): Promise<boolean> {
    const now = Date.now();
    if (this.dbCheckCache && this.dbCheckCache.expiresAt > now) {
      return this.dbCheckCache.value;
    }
    if (this.dbCheckInFlight) {
      return this.dbCheckInFlight;
    }
    const probe = (async () => {
      try {
        const available = await Promise.resolve(
          this.database?.isAvailable() ?? this.dbService?.isAvailable() ?? false,
        );
        if (available) {
          this.dbCheckCache = { value: true, expiresAt: Date.now() + DB_CHECK_TTL_MS };
        } else {
          this.dbCheckCache = undefined;
        }
        return available;
      } catch (error) {
        this.logger.warn(`Database readiness probe failed: ${errorMessage(error)}`);
        this.dbCheckCache = undefined;
        return false;
      } finally {
        this.dbCheckInFlight = undefined;
      }
    })();
    this.dbCheckInFlight = probe;
    return probe;
  }

  private async checkRpc(): Promise<{ ok: boolean; error?: string }> {
    if (!this.rpcService) return { ok: false, error: "Soroban RPC service is not configured" };
    try {
      await withTimeout(this.rpcService.server.getHealth(), 3_000, "Soroban RPC health probe timed out");
      return { ok: true };
    } catch (error) {
      this.logger.warn(`Soroban RPC readiness probe failed: ${errorMessage(error)}`);
      return { ok: false, error: errorMessage(error) };
    }
  }

private async getPostgresAvailability(forceRefresh = false): Promise<boolean> {
    const db = this.database ?? this.dbService;
    if (!db) return false;
    return this.runCachedDbProbe(forceRefresh, () => Promise.resolve(db.isAvailable()));
  }

  private async checkEvidenceStore(
    forceRefresh = false,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.dbService?.isAvailable()) {
      return { ok: false, error: "Database is unavailable" };
    }
    return this.runCachedDbProbe(forceRefresh, async () => {
      try {
        await this.dbService!.withClient(async (client) => {
          await client.query("BEGIN");
          try {
            await client.query(
              `INSERT INTO oracle_events (coverage_type, value, source, severity)
               VALUES ('stablecoin_depeg', 0, 'readiness_probe', 'low')`,
            );
            await client.query("ROLLBACK");
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          }
        });
        return true;
      } catch (error) {
        this.logger.warn(`Oracle evidence store readiness probe failed: ${errorMessage(error)}`);
        return false;
      }
    }).then((ok) => (ok ? { ok: true } : { ok: false, error: "Evidence store probe failed" }));
  }

  /**
   * Memoizes the database probe for a short window so frequent readiness
   * probes do not hit the primary on every call. Successful results are
   * cached for DB_PROBE_TTL_MS; failures only for DB_PROBE_FAILURE_TTL_MS so
   * a failing probe surfaces promptly. Concurrent callers share one in-flight
   * probe. Pass forceRefresh to bypass the cache.
   */
  private async runCachedDbProbe(
    forceRefresh: boolean,
    probe: () => Promise<boolean>,
  ): Promise<boolean> {
    const now = Date.now();
    if (!forceRefresh && this.dbProbeCache && now < this.dbProbeCache.expiresAt) {
      return this.dbProbeCache.result;
    }
    if (!forceRefresh && this.dbProbeInFlight) {
      return this.dbProbeInFlight;
    }
    const inFlight = probe()
      .then((result) => {
        const ttl = result ? DB_PROBE_TTL_MS : DB_PROBE_FAILURE_TTL_MS;
        this.dbProbeCache = { result, expiresAt: Date.now() + ttl };
        return result;
      })
      .catch((error) => {
        this.logger.warn(`Database readiness probe failed: ${errorMessage(error)}`);
        this.dbProbeCache = { result: false, expiresAt: Date.now() + DB_PROBE_FAILURE_TTL_MS };
        return false;
      })
      .finally(() => {
        if (this.dbProbeInFlight === inFlight) {
          this.dbProbeInFlight = null;
        }
      });
this.dbProbeInFlight = inFlight;
    return inFlight;
  }
  }
}

export interface DependencyCheck {
  status: "ok" | "error";
  error?: string;
}

function toDependencyCheck(ok: boolean, fallbackError: string): DependencyCheck {
  return ok ? { status: "ok" } : { status: "error", error: fallbackError };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
