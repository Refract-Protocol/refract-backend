import { ConflictException } from "@nestjs/common";
import { CacheService } from "../cache/cache.service";
import { DatabaseService } from "../db/database.service";
import { FeedDefinition } from "./feed-definition.schema";
import { ACTIVE_FEEDS_CACHE_KEY, FeedDefinitionsService } from "./feed-definitions.service";

// Only injected as types here; mocked so the suite loads without Redis, Postgres or app config.
jest.mock("../cache/cache.service", () => ({ CacheService: class {} }));
jest.mock("../db/database.service", () => ({ DatabaseService: class {} }));

const definition = (overrides: Partial<FeedDefinition> = {}): FeedDefinition => ({
  coverageType: "StablecoinDepeg",
  sources: [{ sourceId: "coingecko", weight: 1, quarantined: false }],
  quorumThreshold: 1,
  freshnessWindowSeconds: 300,
  trustMode: "single_source",
  enabled: true,
  ...overrides,
});

interface Row {
  feed_key: string;
  version: number;
  definition: FeedDefinition;
  previous_definition: FeedDefinition | null;
  change_type: "create" | "update";
  changed_by: string;
  changed_at: Date;
}

const row = (feedKey: string, version = 1, def = definition()): Row => ({
  feed_key: feedKey,
  version,
  definition: def,
  previous_definition: null,
  change_type: version === 1 ? "create" : "update",
  changed_by: "test",
  changed_at: new Date("2026-01-01T00:00:00Z"),
});

/** In-memory stand-in for the append-only oracle_feed_definitions table. */
function setup(initial: Row[] = []) {
  const table = [...initial];
  const latest = () => {
    const byKey = new Map<string, Row>();
    for (const r of table) if (r.version > (byKey.get(r.feed_key)?.version ?? 0)) byKey.set(r.feed_key, r);
    return [...byKey.values()];
  };
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("INSERT INTO")) {
      const inserted: Row = {
        ...row(params[0] as string, params[1] as number, JSON.parse(params[2] as string)),
        previous_definition: params[3] ? JSON.parse(params[3] as string) : null,
      };
      table.push(inserted);
      return { rows: [inserted] };
    }
    if (sql.includes("DISTINCT ON")) return { rows: latest() };
    return { rows: latest().filter((r) => r.feed_key === params[0]) };
  });
  const del = jest.fn(async () => undefined);
  const service = new FeedDefinitionsService(
    { query } as unknown as DatabaseService,
    { del } as unknown as CacheService,
  );
  const fullReads = () => query.mock.calls.filter(([sql]) => sql.includes("DISTINCT ON")).length;
  return { service, query, del, table, fullReads };
}

/** What an oracle tick needs from the service: the definitions in force. */
const tick = (service: FeedDefinitionsService) => service.getEnabledFeeds().map((f) => `${f.feedKey}@${f.version}`);

describe("FeedDefinitionsService snapshot", () => {
  let service: FeedDefinitionsService | undefined;

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    service?.onModuleDestroy();
    jest.useRealTimers();
  });

  it("reads the table once across repeated ticks", async () => {
    const t = setup([row("usdc-depeg"), row("xlm-crash", 3)]);
    service = t.service;
    await service.onModuleInit();

    for (let i = 0; i < 50; i++) expect(tick(service)).toEqual(["usdc-depeg@1", "xlm-crash@3"]);
    await service.listLatest();
    await service.getLatest("usdc-depeg");

    expect(t.query).toHaveBeenCalledTimes(1);
  });

  it("shows an added, updated or disabled feed on the next tick without re-reading the table", async () => {
    const t = setup([row("usdc-depeg")]);
    service = t.service;
    await service.onModuleInit();

    await service.create({ feedKey: "xlm-crash", ...definition({ coverageType: "MarketCrash" }) }, "alice");
    expect(tick(service)).toEqual(["usdc-depeg@1", "xlm-crash@1"]);

    await service.update("usdc-depeg", { expectedVersion: 1, freshnessWindowSeconds: 60 }, "alice");
    expect(tick(service)).toEqual(["usdc-depeg@2", "xlm-crash@1"]);
    expect(service.getCachedFeed("usdc-depeg")?.definition.freshnessWindowSeconds).toBe(60);

    await service.update("xlm-crash", { expectedVersion: 1, enabled: false }, "alice");
    expect(tick(service)).toEqual(["usdc-depeg@2"]);

    expect(t.fullReads()).toBe(1);
    expect(t.del).toHaveBeenCalledWith(ACTIVE_FEEDS_CACHE_KEY);
  });

  it("picks up another instance's write on the periodic reload", async () => {
    const t = setup([row("usdc-depeg")]);
    service = t.service;
    await service.onModuleInit();
    t.table.push(row("usdc-depeg", 2));

    expect(tick(service)).toEqual(["usdc-depeg@1"]);
    await jest.advanceTimersByTimeAsync(15_000);
    expect(tick(service)).toEqual(["usdc-depeg@2"]);
  });

  it("does not let a reload that started before a write roll the write back", async () => {
    const t = setup([row("usdc-depeg")]);
    service = t.service;
    await service.onModuleInit();

    let finishReload!: (result: { rows: Row[] }) => void;
    t.query.mockImplementationOnce(() => new Promise((resolve) => (finishReload = resolve)));
    await jest.advanceTimersByTimeAsync(15_000);
    await service.update("usdc-depeg", { expectedVersion: 1, freshnessWindowSeconds: 60 }, "alice");
    finishReload({ rows: [row("usdc-depeg", 1)] });
    await jest.advanceTimersByTimeAsync(0);

    expect(tick(service)).toEqual(["usdc-depeg@2"]);
  });

  it("keeps the last good snapshot when a reload fails, then recovers", async () => {
    const t = setup([row("usdc-depeg")]);
    service = t.service;
    await service.onModuleInit();
    t.table.push(row("usdc-depeg", 2));

    t.query.mockRejectedValueOnce(new Error("connection refused"));
    await jest.advanceTimersByTimeAsync(15_000);
    expect(tick(service)).toEqual(["usdc-depeg@1"]);
    await jest.advanceTimersByTimeAsync(15_000);
    expect(tick(service)).toEqual(["usdc-depeg@2"]);
  });

  it("checks expectedVersion against the table, not the snapshot", async () => {
    const t = setup([row("usdc-depeg")]);
    service = t.service;
    await service.onModuleInit();
    t.table.push(row("usdc-depeg", 2));

    await expect(service.update("usdc-depeg", { expectedVersion: 1, enabled: false }, "alice")).rejects.toThrow(
      ConflictException,
    );
  });
});
