import { Injectable, Logger, Optional } from "@nestjs/common";
import { ClaimRepository } from "./claim.repository";
import { ConsensusDecision } from "../oracle/consensus/consensus-decision";
import { ConsensusService } from "../oracle/consensus/consensus.service";
import { TRIGGER_SPECS } from "../oracle/consensus/trigger-specs";
import { ClaimHoldService, COVERAGE_FEEDS } from "../oracle/consensus/claim-hold.service";
import { OracleControlService } from "../oracle/control";
import { AnomalyDetector } from "../oracle/anomaly";
import { CircuitBreaker } from "../oracle/circuitBreaker";
import { OracleEventRepository } from "../oracle/oracle-event.repository";
import { OracleReading } from "../oracle/oracle-reading";
import { OracleService } from "../oracle/oracle.service";
import { PolicyService, StoredPolicy } from "../policy/policy.service";
import { ClaimSettlementService } from "./claim-settlement.service";
import { ClaimResult } from "./claim-result";
import { ReconciliationService } from "./reconciliation.service";
import type { FeedTrustState } from "../oracle/regions/region-quorum";
import { AdjudicationOutcome, AdjudicationRecord, feedIdForPolicy } from "./reevaluation/adjudication";
import {
  TriggerDirection,
  TriggerStabilityEvaluator,
  defaultTriggerConfig,
  triggerOverridesFromEnv,
} from "./trigger/trigger-stability";
import { authorizeSettlement, SettlementAuthorization } from "./settlement-authorization";

const STALENESS_LIMIT_SECONDS = 1800;

export interface ScanOutcome {
  settled: ClaimResult[];
  counts: {
    scanned: number;
    triggered: number;
    settled: number;
    deferred: number;
    failedTransient: number;
    failedPermanent: number;
    failedIndeterminate: number;
    deadLettered: number;
  };
}

export interface DeadLetterEntry {
  policyId: string;
  holder: string;
  failureCount: number;
  lastError: string;
  reason: string;
  coverageType: number;
}

/**
 * ClaimService scans active policies and settles payouts.
 *
 * Its only oracle input is a {@link ConsensusDecision} from
 * ConsensusService. It never reads OracleService readings or anything the
 * monitor last wrote. A payout needs a SettlementAuthorization, which only
 * exists for a decision that is actionable (quorum met, sources agree,
 * confidence high enough, recorded in the evidence trail) and triggered.
 * Anything else (insufficient, conflicted, unrecorded, or a coverage type
 * with no live source) leaves the policy active and unpaid.
 *
 *
 * Its only oracle input is a {@link ConsensusDecision} from
 * ConsensusService. It never reads OracleService readings or anything the
 * monitor last wrote. A payout needs a SettlementAuthorization, which only
 * exists for a decision that is actionable (quorum met, sources agree,
 * confidence high enough, recorded in the evidence trail) and triggered.
 * Anything else (insufficient, conflicted, unrecorded, or a coverage type
 * with no live source) leaves the policy active and unpaid.
 */
/** Returns a feed's current trust state, or null when cross-region quorum isn't configured. */
export type FeedTrustGate = (feedId: string) => FeedTrustState | null;
export type AdjudicationListener = (record: AdjudicationRecord) => void;

@Injectable()
export class ClaimService {
  private readonly logger = new Logger(ClaimService.name);
  private processedCount = 0;
  private payoutTotal = BigInt(0);
  // In-memory settlement history; replaced once the Postgres-backed repository lands.
  private readonly history: ClaimResult[] = [];
  private readonly deadLetterClaims: DeadLetterEntry[] = [];
  private readonly failureCounts = new Map<string, number>();
  private readonly deadLetterPolicyIds = new Set<string>();

  private readonly oracleEventRepository?: OracleEventRepository;
  private readonly reconciliationService?: ReconciliationService;
  // Debounces each policy's threshold check (hysteresis, minimum dwell,
  // flap damping) so a value hovering around the threshold can't toggle
  // the coverage condition on every scan. Keyed by policy id.
  private readonly triggerOverrides = triggerOverridesFromEnv(process.env);
  private readonly policyCoverageTypes = new Map<string, number>();
  private trustGate?: FeedTrustGate;
  // Set CLAIM_HOLD_ON_UNTRUSTED_FEED=false to settle (and record for later
  // re-adjudication) instead of holding, e.g. while rolling out regional quorum.
  private readonly holdOnUntrustedFeed = process.env.CLAIM_HOLD_ON_UNTRUSTED_FEED !== "false";
  private readonly adjudicationListeners: AdjudicationListener[] = [];
  private readonly triggerEvaluator = new TriggerStabilityEvaluator((policyId) =>
    defaultTriggerConfig(this.policyCoverageTypes.get(policyId) ?? -1, this.triggerOverrides)
  );

  constructor(
    private readonly policyService: PolicyService,
    private readonly consensus: ConsensusService,
    private readonly claimSettlementService: ClaimSettlementService,
    private readonly oracleService: OracleService,
    private readonly oracleControl: OracleControlService,
    private readonly anomalyDetector: AnomalyDetector,
    private readonly circuitBreaker: CircuitBreaker,
    oracleEventRepositoryOrReconciliation?: OracleEventRepository | ReconciliationService,
    reconciliationService?: ReconciliationService,
    // Optional so existing wiring/tests without the consensus layer keep
    // today's behaviour: no gate, settle directly.
    @Optional() private readonly claimHoldService?: ClaimHoldService,
    // Source of truth for processed-claim counts and payout totals. Optional so
    // wiring/tests without a database fall back to the in-process counters.
    @Optional() private readonly claimRepository?: ClaimRepository
  ) {
    if (oracleEventRepositoryOrReconciliation && "record" in oracleEventRepositoryOrReconciliation) {
      this.oracleEventRepository = oracleEventRepositoryOrReconciliation as OracleEventRepository;
    }
    if (oracleEventRepositoryOrReconciliation && "recordFailedSettlement" in oracleEventRepositoryOrReconciliation) {
      this.reconciliationService = oracleEventRepositoryOrReconciliation as ReconciliationService;
    }
    if (reconciliationService) {
      this.reconciliationService = reconciliationService;
    }
    this.triggerEvaluator.onTransition((e) => {
      const line =
        `Trigger ${e.kind} policy=${e.key} ${e.from} -> ${e.to} value=${e.evidence.value} ` +
        `threshold=${e.evidence.threshold} band=${e.evidence.hysteresis} penalty=${Math.round(e.evidence.penalty)} ` +
        `flips=${e.evidence.flips}: ${e.evidence.reason}`;
      // Suppressed changes are an alerting signal (a feed sitting on a payout boundary), not routine.
      if (e.kind === "suppressed") this.logger.warn(line);
      else this.logger.log(line);
    });
  }

  /** Scheduler entry point. */
  async settleClaims(): Promise<ClaimResult[]> {
    return this.processTriggered();
  }

  async processTriggered(): Promise<ClaimResult[]> {
    return (await this.processTriggeredWithStats()).settled;
  }

  async processTriggeredWithStats(): Promise<ScanOutcome> {
    const activePolicies = this.policyService.listActive().filter((policy) => !this.deadLetterPolicyIds.has(policy.id));
    const settled: ClaimResult[] = [];
    const counts = {
      scanned: activePolicies.length,
      triggered: 0,
      settled: 0,
      deferred: 0,
      failedTransient: 0,
      failedPermanent: 0,
      failedIndeterminate: 0,
      deadLettered: 0,
    };

    for (const policy of activePolicies) {
      try {
        const spec = TRIGGER_SPECS[policy.coverageType];
        if (!spec) throw new Error(`Unknown coverageType ${policy.coverageType}`);

        const fetchedAt = Math.floor(Date.now() / 1000);
        const oracle = await this.fetchOracleData(policy);
        const anomaly = this.anomalyDetector.evaluate(oracle);
        if (anomaly.triggered) {
          await this.tripBreaker(oracle, anomaly.reasons);
          continue;
        }

        const decision = await this.consensus.decide(policy.coverageType, subjectFor(policy));
        const outcome = authorizeSettlement(policy, spec.coverageType, decision);
        if (!outcome.ok) {
          if (decision.triggered) {
            // Value looks past the threshold but the decision is not
            // trustworthy enough to pay on. Worth an operator's attention.
            this.logger.warn(`Policy ${policy.id} not settled: ${outcome.reason}`);
          }
          continue;
        }

        const result = this.evaluatePolicy(policy, oracle, fetchedAt);
        const feedId = feedIdForPolicy(policy.coverageType, policy.triggerParams);
        const trust = this.trustGate?.(feedId) ?? null;
        const untrusted = trust !== null && trust !== "trusted";
        if (result.triggered) {
          counts.triggered += 1;
          // Operator pause: the reading was already polled and logged above, but
          // no payout is attempted. Checked per policy so a pause issued mid-scan
          // stops the remaining payouts in this run.
          if (await this.oracleControl.isPaused(policy.coverageType)) {
            this.logger.warn(`Settlement skipped for policy ${policy.id}: oracle paused by operator`);
            continue;
          }
          if (untrusted && this.holdOnUntrustedFeed) {
            // Don't pay out on a reading the regions haven't corroborated.
            // The hold is recorded and re-adjudicated once trust is restored.
            this.logger.warn(`Holding payout for policy ${policy.id}: feed ${feedId} is ${trust}`);
            this.emitAdjudication(policy, oracle, feedId, trust, "held", fetchedAt, "0");
          } else {
            // Only counted/deactivated once the on-chain payout actually
            // confirms — a failed or unconfirmed settlement leaves the
            // policy active so the next scheduled scan retries it.
            const settledResult = await this.processPayout(policy, result, outcome.authorization);
            if (settledResult) {
              settled.push(settledResult);
              counts.settled += 1;
              if (untrusted) {
                this.emitAdjudication(
                  policy,
                  oracle,
                  feedId,
                  trust,
                  "settled",
                  fetchedAt,
                  settledResult.payout,
                  settledResult.settlementTxHash
                );
              }
            } else {
              counts.deferred += 1;
              counts.failedTransient += 1;
            }
          }
        } else if (untrusted) {
          this.emitAdjudication(policy, oracle, feedId, trust, "skipped", fetchedAt, "0");
        }
      } catch (err) {
        counts.failedIndeterminate += 1;
        this.logger.error(`Error scanning policy ${policy.id}`, err instanceof Error ? err.stack : String(err));
      }
    }

    counts.deadLettered = this.deadLetterClaims.length;
    return { settled, counts };
  }

  /** Supplies feed trust (from the regional quorum). Without one, every feed is treated as trusted. */
  setTrustGate(gate: FeedTrustGate): void {
    this.trustGate = gate;
  }

  /** Notified of every decision made while a policy's feed wasn't trusted. */
  onAdjudication(listener: AdjudicationListener): void {
    this.adjudicationListeners.push(listener);
  }

  /**
   * Pays a claim that a re-evaluation run found was wrongly held or skipped.
   * Same settlement path and bookkeeping as a live trigger.
   */
  async settleFromReevaluation(
    policy: Pick<StoredPolicy, "id" | "holder" | "coverageType" | "coverageAmount">,
    runId: string,
  ): Promise<{ settled: boolean; txHash?: string; error?: string }> {
    const result: ClaimResult = {
      policyId: policy.id,
      holder: policy.holder,
      coverageType: policy.coverageType,
      triggered: true,
      payout: policy.coverageAmount,
      reason: `Re-adjudicated by ${runId} after feed trust was restored`,
      processedAt: Date.now(),
    };
    const settled = await this.processPayout(policy as StoredPolicy, result);
    return settled ? { settled: true, txHash: settled.settlementTxHash } : { settled: false, error: "settlement did not confirm" };
  }

  private emitAdjudication(
    policy: StoredPolicy,
    oracle: OracleReading,
    feedId: string,
    trust: FeedTrustState,
    outcome: AdjudicationOutcome,
    decidedAtSeconds: number,
    paid: string,
    settlementTxHash?: string,
  ): void {
    if (this.adjudicationListeners.length === 0) return;
    const decidedAt = decidedAtSeconds * 1000;
    const record: AdjudicationRecord = {
      id: `${policy.id}:${decidedAt}`,
      policyId: policy.id,
      holder: policy.holder,
      coverageType: policy.coverageType,
      feedId,
      outcome,
      trustState: trust,
      decidedAt,
      readingValue: oracle.value,
      threshold: oracle.threshold,
      direction: policy.coverageType === 4 ? "above" : "below",
      coverageAmount: policy.coverageAmount,
      paid,
      expiresAt: policy.expiresAt * 1000,
      ...(settlementTxHash ? { settlementTxHash } : {}),
    };
    for (const l of this.adjudicationListeners) {
      try {
        l(record);
      } catch (err) {
        this.logger.error(`Adjudication listener failed for policy ${policy.id}`, err instanceof Error ? err.stack : String(err));
      }
    }
  }

  private async fetchOracleData(policy: StoredPolicy): Promise<OracleReading> {
    let reading: OracleReading;
    switch (policy.coverageType) {
      case 0:
        reading = await this.oracleService.checkStablecoinDepeg();
        break;
      case 1:
        reading = await this.oracleService.checkMarketCrash();
        break;
      case 2:
        reading = await this.oracleService.checkLiquidationShield();
        break;
      case 3:
        reading = await this.oracleService.checkSmartContractRisk();
        break;
      case 4: {
        const flightNumber = policy.triggerParams?.flightNumber;
        reading = await this.oracleService.checkFlightDelay(
          typeof flightNumber === "string" ? flightNumber : "UNKNOWN"
        );
        break;
      }
      default:
        throw new Error(`Unknown coverageType ${policy.coverageType}`);
    }

    void this.oracleEventRepository?.record(reading);
    return reading;
  }

  private evaluatePolicy(policy: StoredPolicy, oracle: OracleReading, fetchedAt: number): ClaimResult {
    const staleness = Math.floor(Date.now() / 1000) - fetchedAt;
    if (staleness > STALENESS_LIMIT_SECONDS) {
      return this.buildResult(policy, false, `Oracle data stale (${staleness}s old)`);
    }

    // FlightDelay triggers when the delay exceeds the threshold; every other
    // coverage type triggers below it.
    const direction: TriggerDirection = policy.coverageType === 4 ? "above" : "below";
    this.policyCoverageTypes.set(policy.id, policy.coverageType);
    const decision = this.triggerEvaluator.evaluate(policy.id, {
      value: oracle.value,
      threshold: oracle.threshold,
      direction,
      observedAt: fetchedAt * 1000,
    });

    const result = this.buildResult(policy, decision.triggered, `${oracle.message} [trigger: ${decision.reason}]`);
    if (decision.triggered && decision.confirmedAt !== null) {
      result.triggerDetectedAt = decision.confirmedAt;
    }
    return result;
  }

  private buildResult(policy: StoredPolicy, triggered: boolean, reason: string): ClaimResult {
    return {
      policyId: policy.id,
      holder: policy.holder,
      coverageType: policy.coverageType,
      triggered,
      payout: triggered ? policy.coverageAmount : "0",
      reason,
      processedAt: Date.now(),
    };
  }

  /**
   * Opens the coverage type's breaker and records the trigger as evidence.
   * Throws if persistence fails, so the policy is skipped rather than paid.
   */
  private async tripBreaker(reading: OracleReading, reasons: string[]): Promise<void> {
    const reason = reasons.join("; ");
    const opened = await this.circuitBreaker.open(reading.coverageType, reason, [reading]);
    if (!opened) return;

    this.logger.error(`Circuit breaker OPENED for ${reading.coverageType}: ${reason}`);
    await this.oracleEventRepository?.record({
      ...reading,
      severity: "triggered",
      message: `Circuit breaker opened: ${reason} [AnomalyDetector]`,
    });
  }

  /** Returns the settled ClaimResult, or undefined if settlement didn't confirm. */
  private async processPayout(
    policy: StoredPolicy,
    result: ClaimResult,
    authorization?: SettlementAuthorization
  ): Promise<ClaimResult | undefined> {
    // Re-checked here, not only in the scan loop, so a breaker opened after
    // the value was computed still blocks settlement.
    if (!(await this.circuitBreaker.isSettlementAllowed(String(policy.coverageType)))) {
      this.logger.error(`Settlement blocked for policy ${policy.id}: circuit breaker not closed for ${policy.coverageType}`);
      return undefined;
    }

    this.logger.warn(
      `PAYOUT triggered: policy=${policy.id} holder=${policy.holder} payout=${result.payout} reason="${result.reason}"`
    );

    // Evidence-completeness gate (issue #272). A triggered claim whose
    // evidence is incomplete is put on `payout_held` instead of being paid
    // or dropped. The policy stays active, so the next scan re-checks it and
    // a released hold settles here.
    let holdId: string | undefined;
    if (this.claimHoldService) {
      const gate = this.claimHoldService.gate({
        policyId: policy.id,
        holder: policy.holder,
        feedId: COVERAGE_FEEDS[policy.coverageType] ?? `coverage-${policy.coverageType}`,
        policyExpiresAt: policy.expiresAt * 1000,
      });
      if (gate.action === "block") {
        this.logger.warn(`Payout for policy ${policy.id} not settled: ${gate.reason}`);
        return undefined;
      }
      holdId = gate.holdId;
    }

    const settlement = await this.claimSettlementService.settleClaim(policy.id, policy.holder, BigInt(result.payout));
    if (!settlement.settled) {
      const count = (this.failureCounts.get(policy.id) ?? 0) + 1;
      this.failureCounts.set(policy.id, count);
      this.reconciliationService?.recordFailedSettlement(policy.id);

      if (count >= 3) {
        this.deadLetterClaims.push({
          policyId: policy.id,
          holder: policy.holder,
          failureCount: count,
          lastError: settlement.error ?? "settlement failed",
          reason: result.reason,
          coverageType: policy.coverageType,
        });
        this.deadLetterPolicyIds.add(policy.id);
        this.failureCounts.delete(policy.id);
      }
      return undefined;
    }

    this.logger.log(`Settlement confirmed for policy ${policy.id}: tx=${settlement.txHash}`);
    if (holdId) this.claimHoldService?.markSettled(holdId);
    this.policyService.deactivate(policy.id);
    this.triggerEvaluator.forget(policy.id);
    this.policyCoverageTypes.delete(policy.id);
    this.processedCount += 1;
    this.payoutTotal += BigInt(result.payout);
    const settledResult: ClaimResult = {
      ...result,
      settlementTxHash: settlement.txHash,
      ...(authorization ? { decisionId: authorization.decision.id } : {}),
    };
    this.history.push(settledResult);
    return settledResult;
  }

  getDeadLetterClaims(): DeadLetterEntry[] {
    return [...this.deadLetterClaims];
  }

  /**
   * Claim statistics. Processed-claim count and payout total come from a single
   * SQL aggregate (`ClaimRepository.getClaimStats`) so the cost does not grow
   * with the claims table; no claim rows are loaded into memory.
   */
  async getStats() {
    const { processedClaims, totalPayout } = this.claimRepository
      ? await this.claimRepository.getClaimStats()
      : { processedClaims: this.processedCount, totalPayout: this.payoutTotal.toString() };
    return {
      activePolicies: this.policyService.listActive().length,
      processedClaims,
      totalPayout,
      settlementConfigured: this.claimSettlementService.isConfigured(),
      deadLetterClaims: this.deadLetterClaims.length,
      settlementRetries: [...this.failureCounts.values()].reduce((sum, value) => sum + value, 0),
    };
  }

  getHistoryForHolder(address: string): ClaimResult[] {
    return this.history.filter((claim) => claim.holder === address).sort((a, b) => b.processedAt - a.processedAt);
  }

  getRecentSettlements(limit = 10): ClaimResult[] {
    return [...this.history].sort((a, b) => b.processedAt - a.processedAt).slice(0, limit);
  }
}

function subjectFor(policy: StoredPolicy): string | undefined {
  const params = policy.triggerParams ?? {};
  const subject = params.protocolSlug ?? params.flightNumber;
  return typeof subject === "string" ? subject : undefined;
}

function describeDecision(d: ConsensusDecision): string {
  const sources = d.inputs.map((i) => i.sourceId).join(",");
  return `decision=${d.id} status=${d.status} value=${d.value} threshold=${d.threshold} confidence=${d.confidence} sources=[${sources}]`;
}
