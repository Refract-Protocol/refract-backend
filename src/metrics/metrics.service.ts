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
/**
 * Outcome of one oracle refresh tick.
 * - `success`: readings were fetched and handed on.
 * - `no_consensus`: readings came back but none carried consensus provenance.
 * - `provider_error`: fetching readings failed, or every reading was degraded.
 * - `failure`: any other error caught in the tick loop (processing, publishing, relaying).
 * - `skipped`: the tick did no work (previous tick still running, or infrastructure not ready).
 */
export const ORACLE_TICK_OUTCOMES = ["success", "no_consensus", "provider_error", "failure", "skipped"] as const;
export type OracleTickOutcome = (typeof ORACLE_TICK_OUTCOMES)[number];

@Injectable()
export class MetricsService implements RelayerMetricsSink {
  private readonly logger = new Logger(MetricsService.name);
  private readonly registry = new Registry();

  constructor(@Optional() @Inject(PG_POOL) private readonly pool?: Pool) {
    // Export every tick outcome at 0 from startup, so /metrics always carries
    // the series and failure-rate alerts work before the first failing tick.
    for (const outcome of ORACLE_TICK_OUTCOMES) this.oracleTicks.labels({ outcome }).inc(0);
  }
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
    help: "Oracle refresh ticks, labeled by outcome (success, no_consensus, provider_error, failure, skipped).",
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
  private readonly relayerFeesTotal = new Counter<"outcome">({
    name: "refract_relayer_fees_paid_stroops_total",
    help: METRIC_HELP.refract_relayer_fees_paid_stroops_total,
    labelNames: ["outcome"],
    registers: [this.registry],
  });
  private readonly relayerTxFee = new Histogram({
    name: "refract_relayer_tx_fee_stroops",
    help: METRIC_HELP.refract_relayer_tx_fee_stroops,
    buckets: [100, 1_000, 10_000, 50_000, 100_000, 500_000, 1_000_000, 5_000_000, 10_000_000],
    registers: [this.registry],
  });

  readonly httpMiddleware: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
    if (req.path === "/metrics") {
      next();
      return;
    }

    const startedAt = process.hrtime.bigint();
    res.once("finish", () => {
      const route = typeof req.route?.path === "string" ? req.route.path : "unmatched";
      const labels = {
        method: req.method,
        route,
        status_code: String(res.statusCode),
      };
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
      this.httpRequests.labels(labels).inc();
      this.httpRequestDuration.labels(labels).observe(durationSeconds);
    });
    next();
  };

  recordSchedulerRun(scheduler: string, outcome: Outcome, durationSeconds: number): void {
    this.schedulerRuns.labels({ scheduler, outcome }).inc();
    this.schedulerDuration.labels({ scheduler }).observe(durationSeconds);
  }

  recordOracleCheck(coverageType: string, outcome: OracleOutcome, durationSeconds: number): void {
    this.oracleChecks.labels({ coverage_type: coverageType, outcome }).inc();
    this.oracleCheckDuration.labels({ coverage_type: coverageType }).observe(durationSeconds);
  }

  recordOracleTick(outcome: OracleTickOutcome): void {
    this.oracleTicks.labels({ outcome }).inc();
  }

  recordOracleStage(feed: string, stage: string, durationSeconds: number): void {
    this.oracleStageDuration.labels({ feed, stage }).observe(durationSeconds);
  }

  recordOracleDeadlineBreach(feed: string, stage: string, overrunSeconds: number): void {
    const labels = { feed, stage };
    this.oracleDeadlineBreaches.labels(labels).inc();
    this.oracleDeadlineOverrun.labels(labels).observe(Math.max(0, overrunSeconds));
  }

  recordAlertWebhookFailure(alert: string): void {
    this.alertWebhookFailures.labels({ alert }).inc();
  }

  recordOpenDisputes(count: number): void {
    this.openDisputes.set(count);
  }

  recordRelayerBalance(a: BalanceAssessment, spend: FeeSpendSummary): void {
    this.relayerBalance.set(Number(a.balanceStroops));
    this.relayerSpendable.set(Number(a.spendableStroops));
    this.relayerRunwayHours.set(a.runwayHours ?? -1);
    this.relayerRunwaySubmissions.set(a.runwaySubmissions ?? -1);
    this.relayerFeeRate.set(spend.ratePerHourStroops);
    this.relayerAlertTier.set(tierRank(a.tier));
  }

  recordRelayerFee(feeStroops: bigint, successful: boolean): void {
    const fee = Number(feeStroops);
    this.relayerFeesTotal.labels({ outcome: successful ? "success" : "failure" }).inc(fee);
    this.relayerTxFee.observe(fee);
  }

  async observeSorobanRpc<T>(operation: string, call: () => Promise<T>): Promise<T> {
    const startedAt = process.hrtime.bigint();
    let outcome: Outcome = "success";
    try {
      return await call();
    } catch (error) {
      outcome = "failure";
      throw error;
    } finally {
      const durationSeconds = Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
      this.sorobanRpcDuration.labels({ operation, outcome }).observe(durationSeconds);
    }
  }

  async metrics(): Promise<string> {
    await this.refreshDeadLetterDepth();
    return this.registry.metrics();
  }

  /**
   * Re-queries the dead-letter backlog on every scrape so the gauge never
   * goes stale between polls. Swallows DB errors: a scrape must still
   * succeed with the gauge's last-known value when Postgres is briefly down.
   */
  private async refreshDeadLetterDepth(): Promise<void> {
    if (!this.pool) return;
    try {
      const { rows } = await this.pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM oracle_dead_letters WHERE replayed_at IS NULL`
      );
      this.oracleDeadLetterDepth.set(parseInt(rows[0]?.count ?? "0", 10));
    } catch (error) {
      this.logger.warn(
        `Failed to refresh oracle dead-letter depth gauge: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  get contentType(): string {
    return this.registry.contentType;
  }
}
