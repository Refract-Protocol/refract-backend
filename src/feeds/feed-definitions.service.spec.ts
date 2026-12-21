import { CacheService } from "../cache/cache.service";
import { DatabaseService } from "../db/database.service";
import { ACTIVE_FEEDS_CACHE_KEY, FeedDefinitionsInvalidError, FeedDefinitionsService } from "./feed-definitions.service";
import { FeedDefinition } from "./feed-definition.schema";
import { FeedsController } from "./feeds.controller";

const validDefinition = (overrides: Partial<FeedDefinition> = {}): FeedDefinition => ({
  coverageType: "StablecoinDepeg",
  sources: [{ sourceId: "coingecko", weight: 1, quarantined: false }],
  quorumThreshold: 1,
  freshnessWindowSeconds: 300,
  trustMode: "single_source",
  enabled: true,
  ...overrides,
});

function row(feedKey: string, version: number, definition: unknown) {
  return {
    feed_key: feedKey,
    version,
    definition,
    previous_definition: null,
    change_type: version === 1 ? "create" : "update",
    changed_by: "test",
    changed_at: new Date("2026-01-01T00:00:00Z"),
  };
}

function setup(initialRows: ReturnType<typeof row>[]) {
  const state = { rows: initialRows };
  const query = jest.fn(async (sql: string) => {
    if (/DISTINCT ON \(feed_key\)/.test(sql)) return { rows: state.rows };
    throw new Error(`unexpected query: ${sql}`);
  });
  const db = { query } as unknown as DatabaseService;
  const del = jest.fn(async () => undefined);
  const cacheService = { del } as unknown as CacheService;
  const service = new FeedDefinitionsService(db, cacheService);
  return { service, query, del, state };
}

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
