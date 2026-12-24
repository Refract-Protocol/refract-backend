import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  Optional,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import { DatabaseService } from "../../db/database.service";
import { MetricsService } from "../../metrics/metrics.service";
import { TrustEventsService } from "../../oracle/trust-events.service";
import type { TrustEventInput } from "../../oracle/trust-events";

export const DISPUTE_STATUSES = ["open", "under_review", "upheld", "reversed", "withdrawn"] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];

type BondStatus = "posted" | "forfeited" | "returned";

/** Allowed moves. Upheld, reversed and withdrawn are final. */
const TRANSITIONS: Record<DisputeStatus, readonly DisputeStatus[]> = {
  open: ["under_review", "withdrawn"],
  under_review: ["upheld", "reversed", "withdrawn"],
  upheld: [],
  reversed: [],
  withdrawn: [],
};

const BOND_ON_RESOLUTION: Partial<Record<DisputeStatus, Exclude<BondStatus, "posted">>> = {
  upheld: "forfeited",
  reversed: "returned",
  withdrawn: "returned",
};

const DEFAULT_WINDOW_HOURS = 72;
const UNIQUE_VIOLATION = "23505";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Matches the free-text limit DisputeController already enforces (reason/note); re-checked here since this service is exported for reuse beyond that controller. */
const MAX_FREE_TEXT_LENGTH = 2000;

export interface DisputeRecord {
  id: string;
  decisionId: string;
  policyId: string;
  coverageType: string;
  status: DisputeStatus;
  reason: string;
  bondReference: string;
  bondStatus: BondStatus;
  openedBy: string;
  windowClosesAt: Date;
  resolutionNote: string | null;
  replacementDecisionId: string | null;
  reversal: { amount: string; status: string } | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

interface DisputeRow {
  id: string;
  decisionId: string;
  policyId: string;
  coverageType: string;
  status: DisputeStatus;
  reason: string;
  bondReference: string;
  bondStatus: BondStatus;
  openedBy: string;
  windowClosesAt: Date;
  resolutionNote: string | null;
  replacementDecisionId: string | null;
  reversalAmount: string | null;
  reversalStatus: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

export interface OpenDisputeInput {
  decisionId: string;
  reason: string;
  bondReference: string;
  actor: string;
}

export interface TransitionDisputeInput {
  to: Exclude<DisputeStatus, "open">;
  note?: string;
  replacementDecisionId?: string;
  actor: string;
}

const SELECT_DISPUTE = `
  SELECT d.id, d.decision_id AS "decisionId", d.policy_id AS "policyId",
         p.coverage_type::text AS "coverageType", d.status, d.reason,
         d.bond_reference AS "bondReference", d.bond_status AS "bondStatus",
         d.opened_by AS "openedBy", d.window_closes_at AS "windowClosesAt",
         d.resolution_note AS "resolutionNote",
         d.replacement_decision_id AS "replacementDecisionId",
         r.amount::text AS "reversalAmount", r.status AS "reversalStatus",
         d.created_at AS "createdAt", d.resolved_at AS "resolvedAt"
    FROM claim_disputes d
    JOIN policies p ON p.id = d.policy_id
    LEFT JOIN settlement_reversals r ON r.dispute_id = d.id`;

/** Window per coverage type, in hours. Env: JSON object, e.g. {"default":72,"stablecoin_depeg":24}. */
export function parseDisputeWindows(raw: string | undefined): Record<string, number> {
  if (!raw?.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("DISPUTE_WINDOW_HOURS must be a JSON object of positive hour values");
  }
  const windows: Record<string, number> = {};
  for (const [coverage, hours] of Object.entries(parsed)) {
    if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0) {
      throw new Error(`DISPUTE_WINDOW_HOURS.${coverage} must be a positive number of hours`);
    }
    windows[coverage] = hours;
  }
  return windows;
}

/**
 * Bonded challenge workflow for payout-triggering decisions.
 *
 * Timing is judged by the database clock (`now()` and the settlement's
 * `created_at`), never by the caller's clock. A decision is final once its
 * window has elapsed or a dispute on it has resolved.
 *
 * Bond posting is recorded, not enforced on-chain; the on-chain escrow is out of scope.
 */
@Injectable()
export class DisputeService implements OnApplicationBootstrap {
  private readonly logger = new Logger(DisputeService.name);
  private readonly windows = parseDisputeWindows(process.env.DISPUTE_WINDOW_HOURS);

  constructor(
    private readonly db: DatabaseService,
    private readonly metrics: MetricsService,
    @Optional() private readonly trust?: TrustEventsService,
  ) {}

  /** Seeds the gauge from the database so a restart does not report zero open disputes. */
  onApplicationBootstrap(): Promise<void> {
    return this.refreshOpenGauge();
  }

  windowHoursFor(coverageType: string): number {
    return this.windows[coverageType] ?? this.windows.default ?? DEFAULT_WINDOW_HOURS;
  }

  async open(input: OpenDisputeInput): Promise<DisputeRecord> {
    if (input.reason.length > MAX_FREE_TEXT_LENGTH) {
      throw new BadRequestException(`reason must not exceed ${MAX_FREE_TEXT_LENGTH} characters`);
    }
    const disputeId = await this.inTransaction(async (client) => {
      const settlement = (
        await client.query<{ status: string; policyId: string; coverageType: string }>(
          `SELECT cs.status, cs.policy_id AS "policyId", p.coverage_type::text AS "coverageType"
             FROM claim_settlements cs
             JOIN policies p ON p.id = cs.policy_id
            WHERE cs.decision_id = $1
            FOR UPDATE OF cs`,
          [input.decisionId]
        )
      ).rows[0];
      if (!settlement) throw new NotFoundException(`Unknown decision ${input.decisionId}`);
      if (settlement.status === "pending" || settlement.status === "submitted") {
        throw new ConflictException(`Settlement for ${input.decisionId} is in flight; retry after reconciliation`);
      }
      if (settlement.status !== "confirmed") {
        throw new ConflictException(`Decision ${input.decisionId} did not pay out (settlement ${settlement.status})`);
      }

      const windowSeconds = this.windowHoursFor(settlement.coverageType) * 3600;
      const timing = (
        await client.query<{ closed: boolean }>(
          `SELECT now() >= created_at + make_interval(secs => $2) AS closed
             FROM claim_settlements WHERE decision_id = $1`,
          [input.decisionId, windowSeconds]
        )
      ).rows[0];
      if (timing.closed) throw new ConflictException(`Challenge window for ${input.decisionId} has closed`);

      try {
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO claim_disputes (decision_id, policy_id, reason, bond_reference, opened_by, window_closes_at)
           VALUES ($1, $2, $3, $4, $5,
                   (SELECT created_at + make_interval(secs => $6) FROM claim_settlements WHERE decision_id = $1))
           RETURNING id`,
          [input.decisionId, settlement.policyId, input.reason, input.bondReference, input.actor, windowSeconds]
        );
        return inserted.rows[0].id;
      } catch (err) {
        if ((err as { code?: string }).code === UNIQUE_VIOLATION) {
          throw new ConflictException(`Decision ${input.decisionId} already has a live dispute or is final`);
        }
        throw err;
      }
    });

    const record = await this.get(disputeId);
    await this.afterChange(record, "opened", input.actor);
    return record;
  }

  async transition(id: string, input: TransitionDisputeInput): Promise<DisputeRecord> {
    this.assertUuid(id);
    if (input.note !== undefined && input.note.length > MAX_FREE_TEXT_LENGTH) {
      throw new BadRequestException(`note must not exceed ${MAX_FREE_TEXT_LENGTH} characters`);
    }
    const record = await this.inTransaction(async (client) => {
      const current = (
        await client.query<{ status: DisputeStatus }>(
          `SELECT status FROM claim_disputes WHERE id = $1 FOR UPDATE`,
          [id]
        )
      ).rows[0];
      if (!current) throw new NotFoundException(`Unknown dispute ${id}`);
      if (!TRANSITIONS[current.status].includes(input.to)) {
        throw new ConflictException(
          `Dispute ${id} is ${current.status} and cannot transition to ${input.to}`
        );
      }
      await this.applyTransition(client, id, current.status, input);
      return this.load(client, id);
    });
    await this.afterChange(record, input.to, input.actor);
    return record;
  }

  async resolve(id: string, input: TransitionDisputeInput): Promise<DisputeRecord> {
    this.assertUuid(id);
    if (input.note !== undefined && input.note.length > MAX_FREE_TEXT_LENGTH) {
      throw new BadRequestException(`note must not exceed ${MAX_FREE_TEXT_LENGTH} characters`);
    }
    const record = await this.inTransaction(async (client) => {
      const current = (
        await client.query<{ status: DisputeStatus }>(
          `SELECT status FROM claim_disputes WHERE id = $1 FOR UPDATE`,
          [id]
        )
      ).rows[0];
      if (!current) throw new NotFoundException(`Unknown dispute ${id}`);
      if (current.status !== "open" && current.status !== "under_review") {
        throw new ConflictException(
          `Dispute ${id} is already ${current.status} and can no longer be resolved`
        );
      }
      if (!TRANSITIONS[current.status].includes(input.to)) {
        throw new ConflictException(
          `Dispute ${id} is ${current.status} and cannot transition to ${input.to}`
        );
      }
      await this.applyTransition(client, id, current.status, input);
      return this.load(client, id);
    });
    await this.afterChange(record, input.to, input.actor);
    return record;
  }

  private async applyTransition(
    client: PoolClient,
    id: string,
    from: DisputeStatus,
    input: TransitionDisputeInput,
  ): Promise<void> {
    const bondStatus = BOND_ON_RESOLUTION[input.to];
    await client.query(
      `UPDATE claim_disputes
          SET status = $2,
              resolution_note = COALESCE($3, resolution_note),
              replacement_decision_id = COALESCE($4, replacement_decision_id),
              bond_status = COALESCE($5, bond_status),
              resolved_at = CASE WHEN $2 IN ('upheld','reversed','withdrawn') THEN now() ELSE resolved_at END
        WHERE id = $1`,
      [id, input.to, input.note ?? null, input.replacementDecisionId ?? null, bondStatus ?? null]
    );
    this.logger.log(`Dispute ${id} transitioned ${from} -> ${input.to}`);
  }

  private async load(client: PoolClient, id: string): Promise<DisputeRecord> {
    const row = (await client.query<DisputeRow>(`${SELECT_DISPUTE} WHERE d.id = $1`, [id])).rows[0];
    if (!row) throw new NotFoundException(`Unknown dispute ${id}`);
    return this.toRecord(row);
  }

  async get(id: string): Promise<DisputeRecord> {
    this.assertUuid(id);
    const row = (await this.db.query<DisputeRow>(`${SELECT_DISPUTE} WHERE d.id = $1`, [id])).rows[0];
    if (!row) throw new NotFoundException(`Unknown dispute ${id}`);
    return this.toRecord(row);
  }

  private toRecord(row: DisputeRow): DisputeRecord {
    return {
      id: row.id,
      decisionId: row.decisionId,
      policyId: row.policyId,
      coverageType: row.coverageType,
      status: row.status,
      reason: row.reason,
      bondReference: row.bondReference,
      bondStatus: row.bondStatus,
      openedBy: row.openedBy,
      windowClosesAt: row.windowClosesAt,
      resolutionNote: row.resolutionNote,
      replacementDecisionId: row.replacementDecisionId,
      reversal:
        row.reversalAmount !== null && row.reversalStatus !== null
          ? { amount: row.reversalAmount, status: row.reversalStatus }
          : null,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
    };
  }

  private assertUuid(id: string): void {
    if (!UUID.test(id)) throw new BadRequestException(`Invalid dispute id ${id}`);
  }

  private async inTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  private async afterChange(record: DisputeRecord, event: string, actor: string): Promise<void> {
    await this.refreshOpenGauge();
    this.metrics.incDisputeEvent(event);
    if (!this.trust) return;
    const input: TrustEventInput = {
      type: "dispute",
      subject: record.decisionId,
      actor,
      payload: { disputeId: record.id, status: record.status },
    };
    await this.trust.record(input);
  }

  private async refreshOpenGauge(): Promise<void> {
    const row = (
      await this.db.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM claim_disputes WHERE status IN ('open','under_review')`
      )
    ).rows[0];
    this.metrics.setOpenDisputes(Number(row?.count ?? 0));
  }
}
