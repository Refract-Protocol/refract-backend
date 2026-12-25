import type { Pool } from "pg";
import type { CacheService } from "../cache/cache.service";
import type { OracleEvidenceBuffer } from "./evidence/oracle-evidence-buffer";
import type { OracleDeadLetterRepository } from "./oracle-dead-letter.repository";
import { OracleEventRepository } from "./oracle-event.repository";
import type { OracleReading } from "./oracle-reading";

// These modules pull in app config and are not exercised here.
jest.mock("../db/db.module", () => ({ PG_POOL: "PG_POOL" }));
jest.mock("./evidence/oracle-evidence-buffer", () => ({ OracleEvidenceBuffer: class {} }));
jest.mock("./oracle-status.service", () => ({ OracleStatusService: { invalidate: jest.fn() } }));

function reading(overrides: Partial<OracleReading> = {}): OracleReading {
  return {
    coverageType: "StablecoinDepeg",
    type: "oracle_update",
    value: 0.99,
    threshold: 0.95,
    severity: "low",
    message: "USDC price [CoinGecko]",
    observedAt: new Date(),
    ...overrides,
  };
}

function setup() {
  const query = jest.fn(async (_sql: string, params: unknown[][]) => ({ rowCount: params[0].length }));
  const enqueue = jest.fn(async () => undefined);
  const recordRejection = jest.fn(async () => undefined);
  const repository = new OracleEventRepository(
    { query } as unknown as Pool,
    { enqueue } as unknown as OracleDeadLetterRepository,
    {} as CacheService,
    { recordRejection } as unknown as OracleEvidenceBuffer,
  );
  return { repository, query, enqueue, recordRejection };
}

describe("OracleEventRepository.recordBatch", () => {
  it("writes every admitted reading with a single insert", async () => {
    const { repository, query, enqueue } = setup();
    await repository.recordBatch([
      reading({ value: 1 }),
      reading({ value: 2, coverageType: "MarketCrash", message: "BTC [DeFiLlama]" }),
      reading({ value: 3 }),
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("INSERT INTO oracle_events");
    expect(params.slice(0, 3)).toEqual([
      ["stablecoin_depeg", "market_crash", "stablecoin_depeg"],
      [1, 2, 3],
      ["CoinGecko", "DeFiLlama", "CoinGecko"],
    ]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("inserts only valid readings and reports each rejected one", async () => {
    const { repository, query, enqueue, recordRejection } = setup();
    const unknown = reading({ value: 4, coverageType: "Nope" });
    await repository.recordBatch([
      reading({ value: 1 }),
      reading({ value: 2, observedAt: undefined }),
      reading({ value: 3, observedAt: new Date(0) }),
      unknown,
      reading({ value: 5 }),
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1][1]).toEqual([1, 5]);
    expect(recordRejection).toHaveBeenCalledTimes(2);
    expect(recordRejection).toHaveBeenCalledWith(expect.objectContaining({ value: 2, reason: "MISSING_OBSERVATION_TIME" }));
    expect(recordRejection).toHaveBeenCalledWith(expect.objectContaining({ value: 3, reason: "STALE_OBSERVATION_TIME" }));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith([unknown], "UnknownCoverageType", expect.any(Error));
  });

  it("issues no insert when every reading is rejected", async () => {
    const { repository, query } = setup();
    await repository.recordBatch([reading({ observedAt: undefined })]);
    expect(query).not.toHaveBeenCalled();
  });

  it("dead-letters only the admitted readings when the insert fails", async () => {
    const { repository, query, enqueue } = setup();
    query.mockRejectedValueOnce(new Error("db down"));
    const valid = [reading({ value: 1 }), reading({ value: 2 })];

    await expect(repository.recordBatch([...valid, reading({ observedAt: undefined })])).resolves.toBeUndefined();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(valid, "Error", expect.any(Error));
  });
});
