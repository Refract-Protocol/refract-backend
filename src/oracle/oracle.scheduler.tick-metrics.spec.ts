import { MetricsService } from "../metrics/metrics.service";
import { MetricsController } from "../metrics/metrics.controller";
import { OracleScheduler } from "./oracle.scheduler";
import { OracleReading } from "./oracle-reading";

function reading(overrides: Partial<OracleReading> = {}): OracleReading {
  return {
    coverageType: "StablecoinDepeg",
    type: "oracle_update",
    value: 1,
    threshold: 0.95,
    severity: "low",
    message: "USDC price: $1.0000",
    provenance: { consensus: true },
    ...overrides,
  } as OracleReading;
}

function build(options: { refreshPrices?: jest.Mock; publishAll?: jest.Mock; ready?: boolean } = {}) {
  const metrics = new MetricsService();
  const oracleService = { refreshPrices: options.refreshPrices ?? jest.fn().mockResolvedValue([reading()]) };
  const readingBus = { publishAll: options.publishAll ?? jest.fn().mockResolvedValue(undefined) };
  const health =
    options.ready === undefined
      ? undefined
      : { getInfrastructureReadiness: jest.fn().mockResolvedValue({ ready: options.ready }) };
  const scheduler = new OracleScheduler(
    oracleService as never,
    { broadcastAlert: jest.fn() } as never,
    { maybePublish: jest.fn().mockResolvedValue(null) } as never,
    {} as never,
    {} as never,
    readingBus as never,
    metrics,
    health as never,
  );
  const tick = () => (scheduler as unknown as { refresh(): Promise<void> }).refresh();
  return { metrics, tick, oracleService };
}

const tickLine = (outcome: string, value: number) => `refract_oracle_ticks_total{outcome="${outcome}"} ${value}`;

describe("OracleScheduler tick outcome metric", () => {
  it("exports every outcome at zero before the first tick", async () => {
    const output = await new MetricsService().metrics();
    for (const outcome of ["success", "no_consensus", "provider_error", "failure", "skipped"]) {
      expect(output).toContain(tickLine(outcome, 0));
    }
  });

  it("counts a successful tick", async () => {
    const { metrics, tick } = build();
    await tick();
    expect(await metrics.metrics()).toContain(tickLine("success", 1));
  });

  it("counts a failure caught in the tick loop after readings were fetched", async () => {
    const { metrics, tick } = build({ publishAll: jest.fn().mockRejectedValue(new Error("redis down")) });
    await expect(tick()).resolves.toBeUndefined();
    const output = await metrics.metrics();
    expect(output).toContain(tickLine("failure", 1));
    expect(output).toContain(tickLine("success", 0));
  });

  it("counts a provider error when fetching readings throws", async () => {
    const { metrics, tick } = build({ refreshPrices: jest.fn().mockRejectedValue(new Error("all sources down")) });
    await tick();
    const output = await metrics.metrics();
    expect(output).toContain(tickLine("provider_error", 1));
    expect(output).toContain(tickLine("failure", 0));
  });

  it("counts a tick skipped because infrastructure is not ready", async () => {
    const { metrics, tick } = build({ ready: false });
    await tick();
    const output = await metrics.metrics();
    expect(output).toContain(tickLine("skipped", 1));
    expect(output).toContain(tickLine("success", 0));
  });

  it("counts a tick skipped because the previous one is still running", async () => {
    let release!: (value: OracleReading[]) => void;
    const refreshPrices = jest.fn().mockReturnValue(new Promise<OracleReading[]>((resolve) => (release = resolve)));
    const { metrics, tick } = build({ refreshPrices });

    const first = tick();
    await tick();
    expect(await metrics.metrics()).toContain(tickLine("skipped", 1));

    release([reading()]);
    await first;
    expect(await metrics.metrics()).toContain(tickLine("success", 1));
  });

  it("is rendered by the /metrics controller", async () => {
    const { metrics, tick } = build({ publishAll: jest.fn().mockRejectedValue(new Error("redis down")) });
    await tick();
    const response = { setHeader: jest.fn(), send: jest.fn() };
    await new MetricsController(metrics).metrics(response as never);
    expect(response.send.mock.calls[0][0]).toContain(tickLine("failure", 1));
  });
});
