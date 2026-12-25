import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { Pool } from "pg";
import { PG_POOL } from "../db/db.module";
import { OracleDeadLetterRepository } from "./oracle-dead-letter.repository";
import { CacheService } from "../cache/cache.service";
import { OracleReading } from "./oracle-reading";
import { ReadingAdmissionGate, SourceClockOffset, readingDigest } from "./oracle-timestamp";
import { OracleStatusService } from "./oracle-status.service";
import { OracleEvidenceBuffer } from "./evidence/oracle-evidence-buffer";

type InsertParams = [string, number, string, string, Date, string];

/**
 * Persists oracle readings to the `oracle_events` table defined in
 * src/db/schema.sql. Writes are fire-and-forget via a micro-task queue so
 * they never block the caller (OracleScheduler's broadcast loop or
 * ClaimService's evaluation path).
 *
 * Every reading either lands in oracle_events or in oracle_dead_letters
 * (src/db/migrations/004_oracle_dead_letter_queue.sql). Nothing is dropped.
 *
 * The coverage_type column is an enum in Postgres, matching the five
 * values in schema.sql. We map OracleReading.coverageType (PascalCase) to
 * the snake_case enum values the DB expects.
 *
 * Every reading passes through ReadingAdmissionGate before it is written.
 * Rejected readings are logged with a reason code and never persisted.
 * Replays (same source + observation time + payload digest) are dropped by
 * the oracle_reading_receipts primary key in the same statement as the insert.
 */
@Injectable()
export class OracleEventRepository {
  private readonly logger = new Logger(OracleEventRepository.name);
  private readonly admission = new ReadingAdmissionGate();

  // Normalise OracleService's PascalCase coverageType names to the
  // schema's snake_case coverage_type enum values.
  static readonly COVERAGE_TYPE_MAP: Record<string, string> = {
    StablecoinDepeg: "stablecoin_depeg",
    MarketCrash: "market_crash",
    LiquidationShield: "liquidation_shield",
    SmartContractRisk: "smart_contract_risk",
    FlightDelay: "flight_delay",
  };

  // Receipt insert and event insert are one statement, so a replay can never
  // leave an event row without its receipt (or vice versa). The event row is
  // written only when the receipt insert actually inserted.
  private static readonly INSERT_SQL = `
    WITH receipt AS (
      INSERT INTO oracle_reading_receipts (source, observed_at, payload_digest)
      VALUES ($3::varchar, $5::timestamptz, $6::char(64))
      ON CONFLICT DO NOTHING
      RETURNING 1
    )
    INSERT INTO oracle_events (coverage_type, value, source, severity, observed_at, payload_digest)
    SELECT $1::coverage_type, $2::numeric, $3::varchar, $4::varchar, $5::timestamptz, $6::char(64) FROM receipt`;

  // Multi-row form of INSERT_SQL: one array parameter per column, so the SQL text
  // and parameter count do not depend on batch size. DISTINCT ON keeps the first
  // of any identical readings within the batch, as inserting them in turn would.
  private static readonly INSERT_BATCH_SQL = `
    WITH input AS (
      SELECT * FROM unnest(
        $1::text[], $2::numeric[], $3::text[], $4::text[], $5::timestamptz[], $6::text[]
      ) WITH ORDINALITY AS t (coverage_type, value, source, severity, observed_at, payload_digest, ord)
    ), receipt AS (
      INSERT INTO oracle_reading_receipts (source, observed_at, payload_digest)
      SELECT source, observed_at, payload_digest FROM input ORDER BY ord
      ON CONFLICT DO NOTHING
      RETURNING source, observed_at, payload_digest
    )
    INSERT INTO oracle_events (coverage_type, value, source, severity, observed_at, payload_digest)
    SELECT DISTINCT ON (i.source, i.observed_at, i.payload_digest)
           i.coverage_type::coverage_type, i.value, i.source, i.severity, i.observed_at, i.payload_digest
      FROM input i
      JOIN receipt r
        ON r.source = i.source AND r.observed_at = i.observed_at AND r.payload_digest = i.payload_digest
     ORDER BY i.source, i.observed_at, i.payload_digest, i.ord`;

  constructor(
    @Inject(PG_POOL) private readonly db: Pool,
    private readonly deadLetters: OracleDeadLetterRepository,
    private readonly cache: CacheService,
    // Optional: no provider is registered for this yet (#578 adds the
    // capability without requiring the full evidence-store wiring that
    // would be a separate, much larger undertaking — see report).
    @Optional() private readonly evidenceBuffer?: OracleEvidenceBuffer
  ) {}

  /**
   * Persists one oracle reading. The call is fire-and-forget: errors are
   * logged but never re-thrown so a DB hiccup can never disrupt the
   * oracle broadcast or claim-evaluation paths that call this.
   * Failed readings are written to the dead-letter queue.
   */
  async record(reading: OracleReading): Promise<void> {
    const params = this.admitForInsert(reading);
    if (!params) return;

    try {
      const result = await this.db.query(OracleEventRepository.INSERT_SQL, params);
      if (result.rowCount === 0) {
        this.logger.debug(`Discarded replayed oracle reading from ${params[2]} for ${reading.coverageType}`);
      }
      await OracleStatusService.invalidate(this.cache);
    } catch (err) {
      this.logger.error(
        `Failed to persist oracle event for ${reading.coverageType}`,
        err instanceof Error ? err.message : String(err)
      );
      await this.deadLetters.enqueue([reading], err instanceof Error ? err.constructor.name : "UnknownError", err);
    }
  }

  /**
   * Records multiple readings with a single multi-row insert, which is atomic
   * on its own. Also fire-and-forget. Readings that fail admission are reported
   * individually and left out of the insert; if the insert fails, every
   * admitted reading is dead-lettered.
   */
  async recordBatch(readings: OracleReading[]): Promise<void> {
    if (readings.length === 0) return;
    const admitted: OracleReading[] = [];
    const rows: InsertParams[] = [];
    try {
      for (const reading of readings) {
        if (!OracleEventRepository.COVERAGE_TYPE_MAP[reading.coverageType]) {
          this.logger.warn(`Unknown coverageType "${reading.coverageType}" — dead-lettering oracle reading`);
          await this.deadLetters.enqueue([reading], "UnknownCoverageType", new Error(`Unknown coverageType "${reading.coverageType}"`));
          continue;
        }
        const params = this.admitForInsert(reading);
        if (!params) continue;
        admitted.push(reading);
        rows.push(params);
      }
      if (rows.length === 0) return;

      const columns = rows[0].map((_, column) => rows.map((row) => row[column]));
      const result = await this.db.query(OracleEventRepository.INSERT_BATCH_SQL, columns);
      const replayed = rows.length - (result.rowCount ?? 0);
      if (replayed > 0) {
        this.logger.debug(`Discarded ${replayed} replayed oracle reading(s) from a batch of ${rows.length}`);
      }
      await OracleStatusService.invalidate(this.cache);
    } catch (err) {
      this.logger.error(
        "Failed to persist oracle event batch",
        err instanceof Error ? err.message : String(err)
      );
      await this.deadLetters.enqueue(admitted, err instanceof Error ? err.constructor.name : "UnknownError", err);
    }
  }

  /** Per-source clock offset (receipt − observation), for operators to spot skewed providers. */
  getClockOffsets(): SourceClockOffset[] {
    return this.admission.clockOffsets();
  }

  /**
   * Maps and admits a reading. Returns the insert parameters, or undefined when
   * the reading must not be persisted (unknown coverage type or rejected timestamp).
   */
  private admitForInsert(reading: OracleReading): InsertParams | undefined {
    const coverageType = OracleEventRepository.COVERAGE_TYPE_MAP[reading.coverageType];
    if (!coverageType) {
      this.logger.warn(`Unknown coverageType "${reading.coverageType}" — skipping oracle_events insert`);
      return undefined;
    }

    const source = OracleEventRepository.extractSource(reading.message);
    const admission = this.admission.admit(source, reading.observedAt);
    if (!admission.accepted) {
      this.logger.warn(`Rejected oracle reading ${reading.coverageType} from ${source}: ${admission.reason}`);
      void this.evidenceBuffer?.recordRejection({
        coverageType: reading.coverageType,
        value: reading.value,
        severity: reading.severity,
        source,
        reason: admission.reason,
        observedAt: admission.observedAt,
      });
      return undefined;
    }

    return [coverageType, reading.value, source, reading.severity, admission.observedAt, readingDigest(reading)];
  }

  /**
   * Extracts a short source tag from the oracle message suffix, e.g.
   * "[CoinGecko]" → "CoinGecko", "[DeFiLlama]" → "DeFiLlama".
   * Falls back to "unknown" so the NOT NULL column is always populated.
   */
  static extractSource(message: string): string {
    const match = /\[([^\]]+)\]/.exec(message);
    if (!match) return "unknown";
    // Strip extra context from compound tags like
    // "[CoinGecko; Horizon testnet ledger #123 @ ...]"
    return match[1].split(";")[0].trim().substring(0, 40);
  }
}
