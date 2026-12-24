import { ConflictException } from "@nestjs/common";
import { CacheService } from "../cache/cache.service";
import { DatabaseService } from "../db/database.service";
import { ACTIVE_FEEDS_CACHE_KEY, FeedDefinitionsInvalidError, FeedDefinitionsService } from "./feed-definitions.service";
import { FeedDefinition } from "./feed-definition.schema";
import { FeedsController } from "./feeds.controller";

// Only injected as types here; mocked so the suite loads without Redis, Postgres or app config.
jest.mock("../cache/cache.service", () => ({ CacheService: class {} }));
jest.mock("../db/database.service", () => ({ DatabaseService: class {} }));

const validDefinition = (overrides: Partial<FeedDefinition> = {}): FeedDefinition => ({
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

function row(feedKey: string, version = 1, definition: unknown = validDefinition()): Row {
  return {
    feed_key: feedKey,
    version,
    definition: definition as FeedDefinition,
    previous_definition: null,
    change_type: version === 1 ? "create" : "update",
    changed_by: "test",
    changed_at: new Date("2026-01-01T00:00:00Z"),
  };
}

/** In-memory stand-in for the append-only oracle_feed_definitions table. */
function setup(initialRows: Row[] = []) {
  const state = { rows: [...initialRows] };
  const table = state.rows;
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
    if (/DISTINCT ON \(feed_key\)/.test(sql)) return { rows: latest() };
    if (sql.includes("DISTINCT ON")) return { rows: latest() };
    return { rows: latest().filter((r) => r.feed_key === params[0]) };
  });
  const db = { query } as unknown as DatabaseService;
  const del = jest.fn(async () => undefined);
  const cacheService = { del } as unknown as CacheService;
  const service = new FeedDefinitionsService(db, cacheService);
  const fullReads = () => query.mock.calls.filter(([sql]) => sql.includes("DISTINCT ON")).length;
  return { service, query, del, state, table, fullReads };
}

/** What an oracle tick needs from the service: the definitions in force. */
const tick = (service: FeedDefinitionsService) => service.getEnabledFeeds().map((f) => `${f.feedKey}@${f.version}`);

describe("FeedDefinitionsService", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("reads storage once at startup and serves every request from memory", async () => {
    const { service, query, del } = setup([row("usdc-depeg", 2, validDefinition())]);
    await service.onModuleInit();
    const controller = new FeedsController(service);

    for (let i = 0; i < 5; i++) {
      const list = await controller.list();
      expect(list.feeds.map((f) => f.feedKey)).toEqual(["usdc-depeg"]);
      const one = await controller.getOne("usdc-depeg");
      expect(one.feed.version).toBe(2);
    }
    expect(service.getEnabledFeeds()).toHaveLength(1);

    expect(query).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(ACTIVE_FEEDS_CACHE_KEY);
    service.onModuleDestroy();
  });

  it("does not schedule periodic reloads by default", async () => {
    delete process.env.FEED_DEFINITIONS_RELOAD_MS;
    jest.useFakeTimers();
    try {
      const { service, query } = setup([row("usdc-depeg", 1, validDefinition())]);
      await service.onModuleInit();
      jest.advanceTimersByTime(10 * 60_000);
      expect(query).toHaveBeenCalledTimes(1);
      service.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it("refresh() picks up changed definitions", async () => {
    const { service, query, state } = setup([row("usdc-depeg", 1, validDefinition())]);
    await service.onModuleInit();
    expect((await service.getLatest("usdc-depeg")).definition.enabled).toBe(true);

    state.rows = [
      row("usdc-depeg", 2, validDefinition({ enabled: false })),
      row("xlm-crash", 1, validDefinition({ coverageType: "MarketCrash" })),
    ];
    // Still the startup snapshot until explicitly refreshed.
    expect((await service.listLatest()).map((f) => f.feedKey)).toEqual(["usdc-depeg"]);

    await service.refresh();

    expect((await service.getLatest("usdc-depeg")).version).toBe(2);
    expect(service.getEnabledFeeds().map((f) => f.feedKey)).toEqual(["xlm-crash"]);
    expect(query).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
  });

  it("fails startup loudly when a stored definition is invalid", async () => {
    delete process.env.SANDBOX_MODE;
    const { service } = setup([
      row("usdc-depeg", 1, validDefinition()),
      row("broken", 3, { ...validDefinition(), quorumThreshold: 0 }),
    ]);
    await expect(service.onModuleInit()).rejects.toThrow(FeedDefinitionsInvalidError);
    await expect(service.onModuleInit()).rejects.toThrow(/broken@v3/);
  });

  it("fails startup loudly when storage cannot be read", async () => {
    delete process.env.SANDBOX_MODE;
    const { service, query } = setup([]);
    query.mockRejectedValueOnce(new Error("connection refused"));
    await expect(service.onModuleInit()).rejects.toThrow(/connection refused/);
  });

  it("keeps the previous snapshot when a refresh finds invalid definitions", async () => {
    const { service, state } = setup([row("usdc-depeg", 1, validDefinition())]);
    await service.onModuleInit();
    state.rows = [row("usdc-depeg", 2, { not: "a feed" })];

    await expect(service.refresh()).rejects.toThrow(FeedDefinitionsInvalidError);
    expect((await service.getLatest("usdc-depeg")).version).toBe(1);
    service.onModuleDestroy();
  });

  it("continues with a warning in SANDBOX_MODE", async () => {
    process.env.SANDBOX_MODE = "true";
    const { service } = setup([row("broken", 1, { not: "a feed" })]);
    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(await service.listLatest()).toEqual([]);
    service.onModuleDestroy();
  });
});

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

    await service.create({ feedKey: "xlm-crash", ...validDefinition({ coverageType: "MarketCrash" }) }, "alice");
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
