import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { Counter, Gauge, Histogram, Registry } from "@prometheus-io/client";
import { NextFunction, Request, RequestHandler, Response } from "express";
import type { Pool } from "pg";
import { PG_POOL } from "../db/db.module";
import type { RelayerMetricsSink } from "../stellar/relayer-monitor/relayer-balance-monitor.service";
import { BalanceAssessment, FeeSpendSummary, tierRank } from "../stellar/relayer-monitor/relayer-balance.policy";

// Single source of truth for `# HELP` text; the client emits it before each `# TYPE`.
export const METRIC_HELP = {
  refract_http_requests_total: "Total HTTP requests completed by the backend.",
  refract_http_request_duration_seconds: "HTTP request duration in seconds.",
  refract_scheduler_runs_total: "Completed scheduler runs, labeled by scheduler and outcome.",
  refract_scheduler_run_duration_seconds: "Scheduler run duration in seconds.",
  refract_soroban_rpc_duration_seconds: "Soroban RPC call duration in seconds, labeled by method and outcome.",
  refract_oracle_checks_total: "Oracle checks completed, labeled by coverage type and outcome.",
  refract_oracle_check_duration_seconds: "Oracle check duration in seconds.",
  refract_oracle_ticks_total: "Oracle refresh ticks completed, labeled by outcome.",
  refract_oracle_stage_duration_seconds: "Oracle feed processing duration by feed and pipeline stage.",
  refract_oracle_deadline_breaches_total: "Oracle feed publication deadlines breached, labeled by feed and stage.",
  refract_oracle_deadline_overrun_seconds: "Time by which oracle feed processing exceeded its publication deadline.",
  refract_claim_disputes_open: "Claim disputes currently open or under review.",
  refract_relayer_balance_stroops: "Relayer native balance in stroops.",
  refract_relayer_spendable_stroops: "Relayer balance available for fees after reserve and liabilities, in stroops.",
  refract_relayer_runway_hours: "Hours of fees the relayer can still pay at the current spend rate (-1 when unknown).",
  refract_relayer_runway_submissions: "Submissions the relayer can still pay for at the average fee (-1 when unknown).",
  refract_relayer_fee_spend_per_hour_stroops: "Relayer fee spend per hour over the monitoring window, in stroops.",
  refract_relayer_alert_tier: "Relayer balance alert tier: 0=ok, 1=warning, 2=critical, 3=exhausted.",
  refract_relayer_fees_paid_stroops_total: "Fees charged to the relayer, in stroops, by transaction outcome.",
  refract_relayer_tx_fee_stroops: "Fee charged per relayer-submitted transaction, in stroops.",
} as const;

type Outcome = "success" | "failure";
type OracleOutcome = Outcome | "mocked";
export type OracleTickOutcome = "success" | "no_consensus" | "provider_error";

@Injectable()
export class MetricsService implements RelayerMetricsSink {
  private readonly logger = new Logger(MetricsService.name);
  private readonly registry = new Registry();

  constructor(@Optional() @Inject(PG_POOL) private readonly pool?: Pool) {}
  private readonly httpRequests = new Counter<"method" | "route" | "status_code">({
    name: "refract_http_requests_total",
    help: METRIC_HELP.refract_http_requests_total,
    labelNames: ["method", "route", "status_code"],
    registers: [this.registry],
  });
  private readonly httpRequestDuration = new Histogram<"method" | "route" | "status_code">({
    name: "refract_http_request_duration_seconds",
    help: METRIC_HELP.refract_http_request_duration_seconds,
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });
  private readonly schedulerRuns = new Counter<"scheduler" | "outcome">({
    name: "refract_scheduler_runs_total",
    help: METRIC_HELP.refract_scheduler_runs_total,
    labelNames: ["scheduler", "outcome"],
    registers: [this.registry],
  });
  private readonly schedulerDuration = new Histogram<"scheduler">({
    name: "refract_scheduler_run_duration_seconds",
    help: METRIC_HELP.refract_scheduler_run_duration_seconds,
    labelNames: ["scheduler"],
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
    registers: [this.registry],
  });
  private readonly sorobanRpcDuration = new Histogram<"operation" | "outcome">({
    name: "refract_soroban_rpc_duration_seconds",
    help: METRIC_HELP.refract_soroban_rpc_duration_seconds,
    labelNames: ["operation", "outcome"],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });
  private readonly oracleChecks = new Counter<"coverage_type" | "outcome">({
    name: "refract_oracle_checks_total",
    help: METRIC_HELP.refract_oracle_checks_total,
    labelNames: ["coverage_type", "outcome"],
    registers: [this.registry],
  });
  private readonly oracleCheckDuration = new Histogram<"coverage_type">({
    name: "refract_oracle_check_duration_seconds",
    help: METRIC_HELP.refract_oracle_check_duration_seconds,
    labelNames: ["coverage_type"],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });
  private readonly oracleTicks = new Counter<"outcome">({
    name: "refract_oracle_ticks_total",
    help: METRIC_HELP.refract_oracle_ticks_total,
    labelNames: ["outcome"],
    registers: [this.registry],
  });
  private readonly oracleStageDuration = new Histogram<"feed" | "stage">({
    name: "refract_oracle_stage_duration_seconds",
    help: METRIC_HELP.refract_oracle_stage_duration_seconds,
    labelNames: ["feed", "stage"],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [this.registry],
  });
  private readonly oracleDeadlineBreaches = new Counter<"feed" | "stage">({
    name: "refract_oracle_deadline_breaches_total",
    help: METRIC_HELP.refract_oracle_deadline_breaches_total,
    labelNames: ["feed", "stage"],
    registers: [this.registry],
  });
  private readonly oracleDeadlineOverrun = new Histogram<"feed" | "stage">({
    name: "refract_oracle_deadline_overrun_seconds",
    help: METRIC_HELP.refract_oracle_deadline_overrun_seconds,
    labelNames: ["feed", "stage"],
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });

  private readonly alertWebhookFailures = new Counter<"alert">({
    name: "refract_alert_webhook_failures_total",
    help: "Alert webhook deliveries that failed (network error or non-2xx), labeled by alert title.",
    labelNames: ["alert"],
    registers: [this.registry],
  });

  private readonly openDisputes = new Gauge({
    name: "refract_claim_disputes_open",
    help: METRIC_HELP.refract_claim_disputes_open,
    registers: [this.registry],
  });

  private readonly oracleDeadLetterDepth = new Gauge({
    name: "refract_oracle_dead_letter_queue_depth",
    help: "Oracle readings in the dead-letter queue awaiting replay (see oracle_dead_letters).",
    registers: [this.registry],
  });

  private readonly relayerBalance = new Gauge({
    name: "refract_relayer_balance_stroops",
    help: METRIC_HELP.refract_relayer_balance_stroops,
    registers: [this.registry],
  });
  private readonly relayerSpendable = new Gauge({
    name: "refract_relayer_spendable_stroops",
    help: METRIC_HELP.refract_relayer_spendable_stroops,
    registers: [this.registry],
  });
  private readonly relayerRunwayHours = new Gauge({
    name: "refract_relayer_runway_hours",
    help: METRIC_HELP.refract_relayer_runway_hours,
    registers: [this.registry],
  });
  private readonly relayerRunwaySubmissions = new Gauge({
    name: "refract_relayer_runway_submissions",
    help: METRIC_HELP.refract_relayer_runway_submissions,
    registers: [this.registry],
  });
  private readonly relayerFeeRate = new Gauge({
    name: "refract_relayer_fee_spend_per_hour_stroops",
    help: METRIC_HELP.refract_relayer_fee_spend_per_hour_stroops,
    registers: [this.registry],
  });
  private readonly relayerAlertTier = new Gauge({
    name: "refract_relayer_alert_tier",
    help: METRIC_HELP.refract_relayer_alert_tier,
    registers: [this.registry],
  });
  private readonly relayerFeesPaid = new Counter<"outcome">({
    name: "refract_relayer_fees_paid_stroops_total",
    help: METRIC_HELP.refract_relayer_fees_paid_stroops_total,
    labelNames: ["outcome"],
    registers: [this.registry],
  });
  private readonly relayerTxFee = new Histogram<"outcome">({
    name: "refract_relayer_tx_fee_stroops",
    help: METRIC_HELP.refract_relayer_tx_fee_stroops,
    labelNames: ["outcome"],
    buckets: [100, 500, 1000, 5000, 10000, 50000, 100000, 500000, 1000000],
    registers: [this.registry],
  });

  recordHttpRequest(method: string, route: string, statusCode: number, durationSeconds: number): void {
    const labels = { method, route, status_code: String(statusCode) };
    this.httpRequests.inc(labels);
    this.httpRequestDuration.observe(labels, durationSeconds);
  }

  recordSchedulerRun(scheduler: string, outcome: Outcome, durationSeconds: number): void {
    this.schedulerRuns.inc({ scheduler, outcome });
    this.schedulerDuration.observe({ scheduler }, durationSeconds);
  }

  recordSorobanRpc(operation: string, outcome: Outcome, durationSeconds: number): void {
    this.sorobanRpcDuration.observe({ operation, outcome }, durationSeconds);
  }

  recordOracleCheck(coverageType: string, outcome: OracleOutcome, durationSeconds: number): void {
    this.oracleChecks.inc({ coverage_type: coverageType, outcome });
    this.oracleCheckDuration.observe({ coverage_type: coverageType }, durationSeconds);
  }

  recordOracleTick(outcome: OracleTickOutcome): void {
    this.oracleTicks.inc({ outcome });
  }

  recordOracleStage(feed: string, stage: string, durationSeconds: number): void {
    this.oracleStageDuration.observe({ feed, stage }, durationSeconds);
  }

  recordOracleDeadlineBreach(feed: string, stage: string, overrunSeconds: number): void {
    this.oracleDeadlineBreaches.inc({ feed, stage });
    this.oracleDeadlineOverrun.observe({ feed, stage }, overrunSeconds);
  }

  recordAlertWebhookFailure(alert: string): void {
    this.alertWebhookFailures.inc({ alert });
  }

  setOpenDisputes(count: number): void {
    this.openDisputes.set(count);
  }

  setOracleDeadLetterDepth(depth: number): void {
    this.oracleDeadLetterDepth.set(depth);
  }

  recordRelayerBalance(assessment: BalanceAssessment): void {
    this.relayerBalance.set(assessment.balanceStroops);
    this.relayerSpendable.set(assessment.spendableStroops);
    this.relayerRunwayHours.set(assessment.runwayHours ?? -1);
    this.relayerRunwaySubmissions.set(assessment.runwaySubmissions ?? -1);
    this.relayerFeeRate.set(assessment.feeSpendPerHourStroops);
    this.relayerAlertTier.set(tierRank(assessment.tier));
  }

  recordRelayerFeeSpend(summary: FeeSpendSummary): void {
    this.relayerFeesPaid.inc({ outcome: summary.outcome }, summary.totalStroops);
    this.relayerTxFee.observe({ outcome: summary.outcome }, summary.averageStroops);
  }

  async render(): Promise<string> {
    if (this.pool) {
      try {
        const result = await this.pool.query(
          "SELECT COUNT(*)::int AS count FROM claim_disputes WHERE status IN ('open', 'under_review')",
        );
        this.openDisputes.set(result.rows[0]?.count ?? 0);
      } catch (error) {
        this.logger.warn(`Failed to refresh open dispute gauge: ${(error as Error).message}`);
      }
    }
    return this.registry.metrics();
  }

  middleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      const start = process.hrtime.bigint();
      res.on("finish", () => {
        const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
        const route = req.route?.path ?? req.path ?? "unknown";
        this.recordHttpRequest(req.method, route, res.statusCode, durationSeconds);
      });
      next();
    };
  }
}
