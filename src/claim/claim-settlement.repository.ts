import { Injectable, Logger } from "@nestjs/common";
import { DatabaseService } from "../db/database.service";
import { SettlementErrorClass } from "./settlement-attempt";

export type ClaimSettlementStatus = "pending" | "submitted" | "confirmed" | "failed";

export interface ClaimSettlementRecord {
  decisionId: string;
  policyId: string;
  amount: string;
  status: ClaimSettlementStatus;
  txHash?: string;
  lastError?: string;
}

export interface SettlementAttemptUpsert {
  policyId: string;
  holder: string;
  attemptCount: number;
  lastError?: string;
  lastErrorClass?: "transient" | "permanent" | "indeterminate";
  pendingTxHash?: string;
  errorHistory: unknown[];
}

/** One failed attempt to append; the attempt number itself is assigned in SQL. */
export interface SettlementAttemptInput {
  policyId: string;
  holder: string;
  error?: string;
  errorClass?: SettlementErrorClass;
  pendingTxHash?: string;
  attemptedAt?: Date;
}

export interface SettlementAttemptResult {
  policyId: string;
  recorded: boolean;
  error?: string;
}

const UNIQUE_VIOLATION = "23505";

/**
 * Raised when a settlement read fails at the database layer. Distinct from a
 * null return, which means the row genuinely does not exist.
 */
export class ClaimSettlementReadError extends Error {
  readonly code = "CLAIM_SETTLEMENT_READ_FAILED";

  constructor(readonly decisionId: string, readonly cause?: unknown) {
    super(
      `Failed to read claim settlement for decision ${decisionId}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`
    );
    this.name = "ClaimSettlementReadError";
    Object.setPrototypeOf(this, ClaimSettlementReadError.prototype);
  }
}

/** Raised before any write when an attempt number is not a 1-based integer. */
export class InvalidAttemptNumberError extends Error {
  readonly code = "INVALID_SETTLEMENT_ATTEMPT_NUMBER";

  constructor(readonly policyId: string, readonly attemptCount: number) {
    super(`Invalid settlement attempt number ${attemptCount} for policy ${policyId}: must be an integer >= 1`);
    this.name = "InvalidAttemptNumberError";
    Object.setPrototypeOf(this, InvalidAttemptNumberError.prototype);
  }
}

/**
 * Durable settlement state machine keyed by consensus decision id
 * (see buildDecisionId in src/oracle/oracle-encoding.ts).
 *
 *   pending → submitted → confirmed
 *   pending → failed          (definitively rejected; may be re-claimed)
 *
 * `submitted` and `pending` rows are never resubmitted by this repository:
 * their on-chain outcome is unknown until reconciled against tx_hash.
 */
@Injectable()
export class ClaimSettlementRepository {
  private readonly logger = new Logger(ClaimSettlementRepository.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Takes ownership of a decision for settlement. Returns true only when this
   * caller now holds the claim. False means a non-failed row already exists for
   * this decision or for this policy, so the caller must not submit on-chain.
   */
  async claim(decisionId: string, policyId: string, amount: string, evidence: object): Promise<boolean> {
    try {
      const result = await this.db.query(
        `INSERT INTO claim_settlements (decision_id, policy_id, amount, status, evidence)
         VALUES ($1, $2, $3, 'pending', $4)
         ON CONFLICT (decision_id) DO UPDATE SET
           status = 'pending',
           amount = EXCLUDED.amount,
           evidence = EXCLUDED.evidence,
           last_error = NULL,
           updated_at = now()
         WHERE claim_settlements.status = 'failed'
         RETURNING decision_id`,
        [decisionId, policyId, amount, JSON.stringify(evidence)]
      );
      return result.rows.length > 0;
    } catch (err) {
      // Another decision for the same policy holds an open settlement.
      if ((err as { code?: string }).code === UNIQUE_VIOLATION) return false;
      throw err;
    }
  }

  /**
   * Persists attempt-count/error-history updates for several policies in one
   * round trip instead of one UPSERT per policy. The attempt-counter-cap
   * decision (how many attempts a policy gets) is made by the caller before
   * this is invoked; this only writes whatever rows it is given.
   *
   * Attempt numbers are 1-based. If any is below 1 (or not an integer), throws
   * InvalidAttemptNumberError and writes nothing.
   */
  async recordAttemptsBatch(attempts: SettlementAttemptUpsert[]): Promise<void> {
    if (attempts.length === 0) return;
    for (const { policyId, attemptCount } of attempts) {
      if (!Number.isInteger(attemptCount) || attemptCount < 1) {
        throw new InvalidAttemptNumberError(policyId, attemptCount);
      }
    }

    const columns = ["policy_id", "holder", "attempt_count", "last_error", "last_error_class", "pending_tx_hash", "error_history"];
    const values: unknown[] = [];
    const rows = attempts.map((attempt, i) => {
      const base = i * columns.length;
      values.push(
        attempt.policyId,
        attempt.holder,
        attempt.attemptCount,
        attempt.lastError ?? null,
        attempt.lastErrorClass ?? null,
        attempt.pendingTxHash ?? null,
        JSON.stringify(attempt.errorHistory)
      );
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}::jsonb)`;
    });

    await this.db.query(
      `INSERT INTO settlement_attempts (policy_id, holder, attempt_count, last_error, last_error_class, pending_tx_hash, error_history)
       VALUES ${rows.join(", ")}
       ON CONFLICT (policy_id) DO UPDATE SET
         attempt_count = EXCLUDED.attempt_count,
         last_attempt_at = now(),
         last_error = EXCLUDED.last_error,
         last_error_class = EXCLUDED.last_error_class,
         pending_tx_hash = EXCLUDED.pending_tx_hash,
         error_history = EXCLUDED.error_history,
         updated_at = now()`,
      values
    );
  }

  async findByDecisionId(decisionId: string): Promise<ClaimSettlementRecord | null> {
    try {
      const result = await this.db.query<ClaimSettlementRecord>(
        `SELECT decision_id AS "decisionId", policy_id AS "policyId", amount::text AS amount,
                status, tx_hash AS "txHash", last_error AS "lastError"
         FROM claim_settlements WHERE decision_id = $1`,
        [decisionId]
      );
      return result.rows[0] ?? null;
    } catch (err) {
      this.logger.error(
        `Failed to read claim_settlements for decision ${decisionId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      throw new ClaimSettlementReadError(decisionId, err);
    }
  }

  /** Records the transaction hash before broadcast, so a crash can be reconciled. */
  async markSubmitted(decisionId: string, txHash: string): Promise<void> {
    await this.db.query(
      `UPDATE claim_settlements SET status = 'submitted', tx_hash = $2, updated_at = now()
       WHERE decision_id = $1 AND status = 'pending'`,
      [decisionId, txHash]
    );
  }

  /**
   * Confirms a settlement and updates the policy's claim in one transaction, so
   * claim status, the decision row (evidence + tx hash) never diverge.
   */
  async markConfirmed(decisionId: string, policyId: string, txHash: string): Promise<void> {
    const client = await this.db.getClient();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE claim_settlements SET status = 'confirmed', tx_hash = $2, updated_at = now()
         WHERE decision_id = $1 AND status IN ('pending', 'submitted')`,
        [decisionId, txHash]
      );
      if (updated.rowCount === 0) {
        throw new Error(`Settlement ${decisionId} is not open; refusing to confirm`);
      }
      await client.query(
        `UPDATE claims SET status = 'settled', processed_at = now(), settled_at = now(), updated_at = now()
         WHERE policy_id = $1 AND status <> 'settled'`,
        [policyId]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Records many settlement attempts in a single multi-row insert.
   *
   * If the batch statement fails, it is retried row by row so a single bad row
   * cannot silently drop the rest; each row's outcome is reported individually.
   */
  async recordAttempts(attempts: SettlementAttemptInput[]): Promise<SettlementAttemptResult[]> {
    if (attempts.length === 0) return [];

    const values: unknown[] = [];
    const tuples = attempts.map((attempt, index) => {
      const base = index * 6;
      values.push(
        attempt.policyId,
        attempt.holder,
        attempt.error ?? null,
        attempt.errorClass ?? null,
        attempt.pendingTxHash ?? null,
        attempt.attemptedAt ?? new Date()
      );
      return `($${base + 1}, $${base + 2}, 1, $${base + 6}, $${base + 6}, $${base + 3}, $${base + 4}, $${base + 5})`;
    });

    try {
      await this.db.query(
        `INSERT INTO settlement_attempts
           (policy_id, holder, attempt_count, first_attempt_at, last_attempt_at,
            last_error, last_error_class, pending_tx_hash)
         VALUES ${tuples.join(", ")}
         ON CONFLICT (policy_id) DO UPDATE SET
           holder = EXCLUDED.holder,
           attempt_count = settlement_attempts.attempt_count + 1,
           last_attempt_at = EXCLUDED.last_attempt_at,
           last_error = EXCLUDED.last_error,
           last_error_class = EXCLUDED.last_error_class,
           pending_tx_hash = EXCLUDED.pending_tx_hash,
           error_history = settlement_attempts.error_history ||
             jsonb_build_array(jsonb_build_object(
               'at', EXCLUDED.last_attempt_at,
               'error', EXCLUDED.last_error,
               'class', EXCLUDED.last_error_class
             )),
           updated_at = now()`,
        values
      );
      return attempts.map((attempt) => ({ policyId: attempt.policyId, recorded: true }));
    } catch (err) {
      this.logger.warn(`Bulk settlement attempt insert failed; retrying row by row: ${(err as Error).message}`);
      return this.recordAttemptsIndividually(attempts);
    }
  }

  /** Fallback for a failed batch: one statement per row, reporting each error. */
  private async recordAttemptsIndividually(attempts: SettlementAttemptInput[]): Promise<SettlementAttemptResult[]> {
    const results: SettlementAttemptResult[] = [];
    for (const attempt of attempts) {
      try {
        await this.insertAttempts([attempt]);
        results.push({ policyId: attempt.policyId, recorded: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`Failed to record settlement attempt for policy ${attempt.policyId}: ${message}`);
        results.push({ policyId: attempt.policyId, recorded: false, error: message });
      }
    }
    return results;
  }

  private async insertAttempts(attempts: SettlementAttemptInput[]): Promise<void> {
    const values: unknown[] = [];
    const tuples = attempts.map((attempt, index) => {
      const base = index * 6;
      values.push(
        attempt.policyId,
        attempt.holder,
        attempt.error ?? null,
        attempt.errorClass ?? null,
        attempt.pendingTxHash ?? null,
        attempt.attemptedAt ?? new Date()
      );
      return `($${base + 1}, $${base + 2}, 1, $${base + 6}, $${base + 6}, $${base + 3}, $${base + 4}, $${base + 5})`;
    });

    await this.db.query(
      `INSERT INTO settlement_attempts
         (policy_id, holder, attempt_count, first_attempt_at, last_attempt_at,
          last_error, last_error_class, pending_tx_hash)
       VALUES ${tuples.join(", ")}
       ON CONFLICT (policy_id) DO UPDATE SET
         holder = EXCLUDED.holder,
         attempt_count = settlement_attempts.attempt_count + 1,
         last_attempt_at = EXCLUDED.last_attempt_at,
         last_error = EXCLUDED.last_error,
         last_error_class = EXCLUDED.last_error_class,
         pending_tx_hash = EXCLUDED.pending_tx_hash,
         error_history = settlement_attempts.error_history ||
           jsonb_build_array(jsonb_build_object(
             'at', EXCLUDED.last_attempt_at,
             'error', EXCLUDED.last_error,
             'class', EXCLUDED.last_error_class
           )),
         updated_at = now()`,
      values
    );
  }

  /**
   * Only for a definitive on-chain rejection. A timeout whose outcome is unknown
   * must stay open for reconciliation instead of being marked failed.
   */
  async markFailed(decisionId: string, error: string): Promise<void> {
    await this.db.query(
      `UPDATE claim_settlements SET status = 'failed', last_error = $2, updated_at = now()
       WHERE decision_id = $1 AND status = 'pending'`,
      [decisionId, error]
    );
    this.logger.warn(`Settlement ${decisionId} marked failed: ${error}`);
  }
}
