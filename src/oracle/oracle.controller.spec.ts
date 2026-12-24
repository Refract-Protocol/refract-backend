import { oracleStatusResponseSchema } from "../common/oracle-status.schemas";
import type { OracleReading } from "./oracle-reading";
import { OracleController } from "./oracle.controller";
import type { OracleService } from "./oracle.service";

// Only the injected instance matters here; the real module pulls in HTTP and config.
jest.mock("./oracle.service", () => ({ OracleService: class {} }));

const reading = (overrides: Partial<OracleReading> = {}): OracleReading => ({
  coverageType: "StablecoinDepeg",
  type: "oracle_update",
  value: 1,
  threshold: 0.95,
  severity: "low",
  message: "ok",
  source: "coingecko",
  ...overrides,
});

const getStatus = (readings: OracleReading[]) =>
  new OracleController({ checkAll: async () => readings } as unknown as OracleService).getStatus();

describe("GET /api/v1/oracle/status", () => {
  it("returns a healthy summary and leaves the readings unchanged", async () => {
    const readings = [reading(), reading({ coverageType: "MarketCrash" })];
    const response = await getStatus(readings);
    expect(response.readings).toEqual(readings);
    expect(response.summary).toBe("Oracle status is healthy and all checks are reporting live readings.");
    expect(oracleStatusResponseSchema.safeParse(response).success).toBe(true);
  });

  it("names the failing component when degraded", async () => {
    const { summary } = await getStatus([
      reading(),
      reading({ coverageType: "SmartContractRisk", source: "defillama", degraded: true }),
    ]);
    expect(summary).toBe("Oracle status is degraded because SmartContractRisk (source defillama) is failing.");
  });

  it("names every failing component, including readings rejected as stale", async () => {
    const { summary } = await getStatus([
      reading({ degraded: true }),
      reading({ coverageType: "MarketCrash", usable: false }),
    ]);
    expect(summary).toBe(
      "Oracle status is degraded because StablecoinDepeg (source coingecko) and MarketCrash (source coingecko) are failing."
    );
  });

  it("does not claim to be healthy without readings", async () => {
    expect((await getStatus([])).summary).toMatch(/unknown/);
  });

  it("requires summary in the response schema", () => {
    expect(oracleStatusResponseSchema.safeParse({ readings: [] }).success).toBe(false);
  });
});
