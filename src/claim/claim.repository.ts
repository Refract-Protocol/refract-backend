import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../db/database.service';
import {
  computeLossRatio,
  CoverageAggregate,
  CoverageTypeKey,
  LossRatioReport,
} from '../analytics/loss-ratio';

export interface ClaimRecord {
  id: string;
  policyId: string;
  coverageType: string;
  status: string;
  payoutAmount?: string | number | null;
  premiumAmount?: string | number | null;
  triggerDetectedAt?: Date | string | null;
  processedAt?: Date | string | null;
}

export interface OnChainClaimInput {
  policyUuid: string;
  holder: string;
  coverageType: number;
  payout: bigint;
  triggerValue: number;
  triggerSource: string;
  txHash: string;
}

const COVERAGE_TYPE_DB = [
  'stablecoin_depeg',
  'market_crash',
  'liquidation_shield',
  'smart_contract_risk',
  'flight_delay',
] as const;

/**
 * Per-coverage-type operational performance metrics derived from the claims
 * table. Latency is measured from the moment a trigger was first detected
 * (claims.trigger_detected_at) to the moment the payout was confirmed on-chain
 * (claims.processed_at). Percentiles are computed in SQL via PERCENTILE_CONT so
 * the numbers stay correct as the dataset grows.
 */
export interface SettlementLatencyStats {
  coverageType: string;
  sampleSize: number;
  p50LatencySeconds: number;
  p90LatencySeconds: number;
  p99LatencySeconds: number;
  avgLatencySeconds: number;
  totalClaims: number;
  settledClaims: number;
  totalPayoutAmount: number;
  totalPremiumAmount: number;
  lossRatio: number | null;
}

interface SettlementLatencyRow {
  coverage_type: string;
  sample_size: string | number;
  p50_latency_seconds: string | number | null;
  p90_latency_seconds: string | number | null;
  p99_latency_seconds: string | number | null;
  avg_latency_seconds: string | number | null;
  total_claims: string | number;
  settled_claims: string | number;
  total_payout_amount: string | number | null;
  total_premium_amount: string | number | null;
}

/**
 * A settled claim joined to the consensus decision and evidence record that
 * justify it. Used by the incident timeline generator and the DR restore drill.
 */
export interface SettledClaimWithEvidence {
  claimId: string;
  policyId: string;
  coverageType: string;
  status: string;
  payoutAmount: number | null;
  processedAt: string;
  decisionId: string | null;
  feedId: string | null;
  evidenceId: string | null;
  evidenceSequence: number | null;
}

interface SettledClaimWithEvidenceRow {
  claim_id: string;
  policy_id: string;
  coverage_type: string;
  status: string;
  payout_amount: string | number | null;
  processed_at: string | Date;
  decision_id: string | null;
  feed_id: string | null;
  evidence_id: string | null;
  evidence_sequence: string | number | null;
}

/**
 * Result of the referential-integrity check: every settled claim in the window
 * must have a linked consensus decision and an evidence record.
 */
export interface SettledClaimIntegrityReport {
  windowStart: string;
  windowEnd: string;
  settledClaims: number;
  claimsMissingDecision: number;
  claimsMissingEvidence: number;
  missingDecisionClaimIds: string[];
  missingEvidenceClaimIds: string[];
  ok: boolean;
}

interface SettledClaimIntegrityRow {
  claim_id: string;
  has_decision: boolean;
  has_evidence: boolean;
}

/** Per-feed row counts used by the restore verification drill. */
export interface FeedRowCount {
  feedId: string;
  claimCount: number;
  settledClaimCount: number;
}

export interface ClaimStatsAggregate {
  processedClaims: number;
  totalPayout: string;
}

interface ClaimStatsAggregateRow {
  processed_claims: string | number | null;
  total_payout: string | number | null;
}

interface FeedRowCountRow {
  feed_id: string;
  claim_count: string | number;
  settled_claim_count: string | number;
}

/**
 * Query-budget policy: every query against the claims/evidence tables must
 * bound its timestamp range. These helpers reject unbounded windows loudly
 * rather than silently scanning the full history.
 */
const MAX_QUERY_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_INTEGRITY_SAMPLE_IDS = 100;

function assertBoundedWindow(windowStart: Date, windowEnd: Date): void {
  if (!(windowStart instanceof Date) || Number.isNaN(windowStart.getTime())) {
    throw new Error('Query budget violation: windowStart must be a valid Date');
  }
  if (!(windowEnd instanceof Date) || Number.isNaN(windowEnd.getTime())) {
    throw new Error('Query budget violation: windowEnd must be a valid Date');
  }
  if (windowEnd.getTime() <= windowStart.getTime()) {
    throw new Error('Query budget violation: windowEnd must be after windowStart');
  }
  if (windowEnd.getTime() - windowStart.getTime() > MAX_QUERY_WINDOW_MS) {
    throw new Error(
      `Query budget violation: window exceeds ${MAX_QUERY_WINDOW_MS / (24 * 60 * 60 * 1000)} days; narrow the range or paginate`,
    );
  }
}

@Injectable()
export class ClaimRepository {
  constructor(private readonly db: DatabaseService) {}

  async save(result: ClaimRecord): Promise<ClaimRecord> {
    await this.db.query(
      `INSERT INTO claims (id, policy_id, coverage_type, status, payout_amount, premium_amount, trigger_detected_at, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         payout_amount = EXCLUDED.payout_amount,
         premium_amount = EXCLUDED.premium_amount,
         trigger_detected_at = EXCLUDED.trigger_detected_at,
         processed_at = EXCLUDED.processed_at`,
      [
        result.id,
        result.policyId,
        result.coverageType,
        result.status,
        result.payoutAmount ?? null,
        result.premiumAmount ?? null,
        result.triggerDetectedAt ?? null,
        result.processedAt ?? null,
      ],
    );
    return result;
  }

  async findById(id: string): Promise<ClaimRecord | null> {
    const result = await this.db.query<ClaimRecord>(
      `SELECT id, policy_id AS "policyId", coverage_type AS "coverageType", status,
              payout_amount AS "payoutAmount", premium_amount AS "premiumAmount",
              trigger_detected_at AS "triggerDetectedAt", processed_at AS "processedAt"
       FROM claims WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Bounded batch of open (not yet settled) claims, oldest-first by
   * trigger_detected_at. The LIMIT is applied in SQL so callers never
   * materialize the full open-claims set just to take a slice of it.
   */
  async findOpenClaimsBatch(limit: number): Promise<ClaimRecord[]> {
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), 1000);
    const result = await this.db.query<ClaimRecord>(
      `SELECT id, policy_id AS "policyId", coverage_type AS "coverageType", status,
              payout_amount AS "payoutAmount", premium_amount AS "premiumAmount",
              trigger_detected_at AS "triggerDetectedAt", processed_at AS "processedAt"
       FROM claims
       WHERE status <> 'settled'
       ORDER BY trigger_detected_at ASC NULLS LAST, id ASC
       LIMIT $1`,
      [bounded],
    );
    return result.rows;
  }

  async insertFromChain(input: OnChainClaimInput): Promise<void> {
    const coverageType = COVERAGE_TYPE_DB[input.coverageType];
    if (!coverageType) {
      throw new Error(`Unknown coverage type ordinal: ${input.coverageType}`);
    }
    await this.db.query(
      `INSERT INTO claims
         (policy_id, holder, coverage_type, payout, trigger_value, trigger_source, tx_hash)
       SELECT $1, $2, $3::coverage_type, $4, $5, $6, $7
       WHERE NOT EXISTS (SELECT 1 FROM claims WHERE tx_hash = $7)`,
      [
        input.policyUuid,
        input.holder,
        coverageType,
        input.payout.toString(),
        input.triggerValue,
        input.triggerSource,
        input.txHash,
      ],
    );
  }

  /**
   * Operational-performance reporting: settlement latency percentiles and loss
   * ratio per coverage type. Financial/treasury reporting lives elsewhere; this
   * query is scoped to claim-settlement performance only.
   */
  async getSettlementLatencyStats(): Promise<SettlementLatencyStats[]> {
    const rows = await this.db.query<SettlementLatencyRow>(
      `WITH settled AS (
         SELECT
           coverage_type,
           payout_amount,
           premium_amount,
           EXTRACT(EPOCH FROM (processed_at - trigger_detected_at)) AS latency_seconds
         FROM claims
         WHERE processed_at IS NOT NULL
           AND trigger_detected_at IS NOT NULL
           AND processed_at >= trigger_detected_at
       ),
       latency AS (
         SELECT
           coverage_type,
           COUNT(*) AS sample_size,
           PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY latency_seconds) AS p50_latency_seconds,
           PERCENTILE_CONT(0.90) WITHIN GROUP (ORDER BY latency_seconds) AS p90_latency_seconds,
           PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY latency_seconds) AS p99_latency_seconds,
           AVG(latency_seconds) AS avg_latency_seconds
         FROM settled
         GROUP BY coverage_type
       ),
       totals AS (
         SELECT
           coverage_type,
           COUNT(*) AS total_claims,
           COUNT(*) FILTER (WHERE processed_at IS NOT NULL) AS settled_claims,
           COALESCE(SUM(payout_amount) FILTER (WHERE processed_at IS NOT NULL), 0) AS total_payout_amount,
           COALESCE(SUM(premium_amount), 0) AS total_premium_amount
         FROM claims
         GROUP BY coverage_type
       )
       SELECT
         t.coverage_type,
         COALESCE(l.sample_size, 0) AS sample_size,
         COALESCE(l.p50_latency_seconds, 0) AS p50_latency_seconds,
         COALESCE(l.p90_latency_seconds, 0) AS p90_latency_seconds,
         COALESCE(l.p99_latency_seconds, 0) AS p99_latency_seconds,
         COALESCE(l.avg_latency_seconds, 0) AS avg_latency_seconds,
         t.total_claims,
         t.settled_claims,
         t.total_payout_amount,
         t.total_premium_amount
       FROM totals t
       LEFT JOIN latency l ON l.coverage_type = t.coverage_type
       ORDER BY t.coverage_type ASC`,
    );

    return rows.rows.map((row) => {
      const totalPremium = toNumber(row.total_premium_amount);
      const totalPayout = toNumber(row.total_payout_amount);
      return {
        coverageType: row.coverage_type,
        sampleSize: toNumber(row.sample_size),
        p50LatencySeconds: toNumber(row.p50_latency_seconds),
        p90LatencySeconds: toNumber(row.p90_latency_seconds),
        p99LatencySeconds: toNumber(row.p99_latency_seconds),
        avgLatencySeconds: toNumber(row.avg_latency_seconds),
        totalClaims: toNumber(row.total_claims),
        settledClaims: toNumber(row.settled_claims),
        totalPayoutAmount: totalPayout,
        totalPremiumAmount: totalPremium,
        lossRatio: totalPremium > 0 ? totalPayout / totalPremium : null,
      };
    });
  }

  /**
   * Bounded-range lookup of settled claims with their consensus decision and
   * evidence references. Used by the incident timeline generator to assemble
   * "claims settled, held, or reversed" for an incident window.
   *
   * The timestamp predicate is mandatory (query-budget policy) and is applied
   * on the partition key (processed_at) so only the relevant partitions are
   * scanned.
   */
  async findSettledClaimsWithEvidence(
    windowStart: Date,
    windowEnd: Date,
    options: { feedId?: string; limit?: number } = {},
  ): Promise<SettledClaimWithEvidence[]> {
    assertBoundedWindow(windowStart, windowEnd);
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 5000);

    const params: unknown[] = [windowStart, windowEnd];
    let feedFilter = '';
    if (options.feedId) {
      params.push(options.feedId);
      feedFilter = `AND c.feed_id = $${params.length}`;
    }
    params.push(limit);

    const rows = await this.db.query<SettledClaimWithEvidenceRow>(
      `SELECT
         c.id AS claim_id,
         c.policy_id,
         c.coverage_type,
         c.status,
         c.payout_amount,
         c.processed_at,
         d.id AS decision_id,
         d.feed_id,
         e.id AS evidence_id,
         e.sequence AS evidence_sequence
       FROM claims c
       LEFT JOIN consensus_decisions d ON d.id = c.decision_id
       LEFT JOIN evidence_ledger e ON e.decision_id = d.id
       WHERE c.processed_at >= $1
         AND c.processed_at < $2
         ${feedFilter}
       ORDER BY c.processed_at ASC, c.id ASC
       LIMIT $${params.length}`,
      params,
    );

    return rows.map((row) => ({
      claimId: row.claim_id,
      policyId: row.policy_id,
      coverageType: row.coverage_type,
      status: row.status,
      payoutAmount: toNullableNumber(row.payout_amount),
      processedAt: toIsoString(row.processed_at),
      decisionId: row.decision_id,
      feedId: row.feed_id,
      evidenceId: row.evidence_id,
      evidenceSequence: toNullableNumber(row.evidence_sequence),
    }));
  }

  /**
   * Referential-integrity check used by the DR restore drill: every settled
   * claim in the window must have a consensus decision and an evidence record.
   * Returns a bounded sample of offending claim ids for diagnostics.
   */
  async verifySettledClaimIntegrity(
    windowStart: Date,
    windowEnd: Date,
  ): Promise<SettledClaimIntegrityReport> {
    assertBoundedWindow(windowStart, windowEnd);

    const rows = await this.db.query<SettledClaimIntegrityRow>(
      `SELECT
         c.id AS claim_id,
         (c.decision_id IS NOT NULL AND d.id IS NOT NULL) AS has_decision,
         (e.id IS NOT NULL) AS has_evidence
       FROM claims c
       LEFT JOIN consensus_decisions d ON d.id = c.decision_id
       LEFT JOIN evidence_ledger e ON e.decision_id = d.id
       WHERE c.processed_at >= $1
         AND c.processed_at < $2
         AND c.status = 'settled'`,
      [windowStart, windowEnd],
    );

    const missingDecisionClaimIds: string[] = [];
    const missingEvidenceClaimIds: string[] = [];
    for (const row of rows) {
      if (!row.has_decision && missingDecisionClaimIds.length < MAX_INTEGRITY_SAMPLE_IDS) {
        missingDecisionClaimIds.push(row.claim_id);
      }
      if (!row.has_evidence && missingEvidenceClaimIds.length < MAX_INTEGRITY_SAMPLE_IDS) {
        missingEvidenceClaimIds.push(row.claim_id);
      }
    }

    const claimsMissingDecision = rows.filter((row) => !row.has_decision).length;
    const claimsMissingEvidence = rows.filter((row) => !row.has_evidence).length;

    return {
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      settledClaims: rows.length,
      claimsMissingDecision,
      claimsMissingEvidence,
      missingDecisionClaimIds,
      missingEvidenceClaimIds,
      ok: claimsMissingDecision === 0 && claimsMissingEvidence === 0,
    };
  }

  /**
   * Per-coverage-type premium and claims-paid totals for the loss-ratio report,
   * computed by a single SQL aggregate. Only one row per coverage type comes
   * back, so the cost scales with the number of coverage types rather than with
   * the total claim count.
   *
   * Claims paid are settled claims only; a claim with no settlement contributes
   * nothing. Sums are cast to text so NUMERIC values reach `BigInt` without
   * float64 precision loss.
   */
  async getLossRatioAggregates(): Promise<CoverageAggregate[]> {
    const result = await this.db.query<LossRatioAggregateRow>(
      `WITH premiums AS (
         SELECT coverage_type, SUM(amount) AS premium_collected
         FROM premium_revenue
         GROUP BY coverage_type
       ),
       paid AS (
         SELECT coverage_type, SUM(payout) AS claims_paid
         FROM claims
         WHERE status = 'settled'
         GROUP BY coverage_type
       )
       SELECT
         COALESCE(p.coverage_type, c.coverage_type)::text AS coverage_type,
         COALESCE(p.premium_collected, 0)::text AS premium_collected,
         COALESCE(c.claims_paid, 0)::text AS claims_paid
       FROM premiums p
       FULL OUTER JOIN paid c ON c.coverage_type = p.coverage_type
       ORDER BY 1 ASC`,
    );

    return result.rows.map((row) => ({
      coverageType: row.coverage_type as CoverageTypeKey,
      premiumCollected: toBigInt(row.premium_collected),
      claimsPaid: toBigInt(row.claims_paid),
    }));
  }

  /** Loss-ratio report built from {@link getLossRatioAggregates}. */
  async getLossRatioReport(): Promise<LossRatioReport> {
    return computeLossRatio(await this.getLossRatioAggregates());
  }

  /**
   * Single-query aggregate for the public stats summary. Counts settled claims
   * and sums their payouts in the database so the endpoint does not load rows.
   *
   * The payout sum is cast to text in SQL and returned verbatim: base-unit
   * totals can exceed Number.MAX_SAFE_INTEGER, so it must never round-trip
   * through a JS number.
   */
  async getClaimStats(): Promise<ClaimStatsAggregate> {
    const result = await this.db.query<ClaimStatsAggregateRow>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'settled') AS processed_claims,
         COALESCE(SUM(payout_amount) FILTER (WHERE status = 'settled'), 0)::text AS total_payout
       FROM claims`,
    );
    const row = result.rows[0];
    return {
      processedClaims: toNumber(row?.processed_claims),
      totalPayout: toDecimalString(row?.total_payout),
    };
  }

  /**
   * Per-feed row counts within a bounded window, used by the restore
   * verification drill to compare a restored database against the source
   * backup within tolerance.
   */
  async getFeedRowCounts(windowStart: Date, windowEnd: Date): Promise<FeedRowCount[]> {
    assertBoundedWindow(windowStart, windowEnd);

    const rows = await this.db.query<FeedRowCountRow>(
      `SELECT
         c.feed_id,
         COUNT(*) AS claim_count,
         COUNT(*) FILTER (WHERE c.status = 'settled') AS settled_claim_count
       FROM claims c
       WHERE c.processed_at >= $1
         AND c.processed_at < $2
         AND c.feed_id IS NOT NULL
       GROUP BY c.feed_id
       ORDER BY c.feed_id ASC`,
      [windowStart, windowEnd],
    );

    return rows.map((row) => ({
      feedId: row.feed_id,
      claimCount: toNumber(row.claim_count),
      settledClaimCount: toNumber(row.settled_claim_count),
    }));
  }
}

interface LossRatioAggregateRow {
  coverage_type: string;
  premium_collected: string | null;
  claims_paid: string | null;
}

/**
 * Parses a NUMERIC aggregate rendered as text. SUM over 1e7 fixed-point
 * amounts is integral; a fractional part (never expected) is truncated so
 * `BigInt` does not throw.
 */
function toBigInt(value: string | null | undefined): bigint {
  if (value === null || value === undefined || value === '') {
    return 0n;
  }
  const [whole] = value.split('.');
  return BigInt(whole);
}

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toNumber(value: string | number | null | undefined): number {
  if (value === null || value === undefined) {
    return 0;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  // Aggregates over an empty result set (e.g. AVG with no rows) surface as
  // NaN; report them as 0 so callers never see NaN in a stats response.
  return Number.isFinite(parsed) ? parsed : 0;
}

function toDecimalString(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return '0';
  }
  const text = String(value).trim();
  // SUM over an integer column is integral; strip a trailing ".0..." if the
  // column type ever yields one, and fall back to 0 for anything unexpected.
  const integral = text.replace(/\.0+$/, '');
  return /^-?\d+$/.test(integral) ? integral : '0';
}

function toNullableNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
