import * as priceAdapters from "./price-adapters";
import * as tvlAdapters from "./tvl-adapters";
import { createSourceRegistry, getSourceRegistry, resetSourceRegistry } from "./source-registry";

describe("getSourceRegistry", () => {
  const env = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    COINGECKO_BASE_URL: "https://coingecko.test",
    DEFILLAMA_BASE_URL: "https://llama.test",
    KRAKEN_BASE_URL: "https://kraken.test",
    ...overrides,
  });

  let coingecko: jest.SpyInstance;
  let defillama: jest.SpyInstance;

  beforeEach(() => {
    resetSourceRegistry();
    // Count constructions while still building the real adapters.
    const RealCoinGecko = priceAdapters.CoinGeckoPriceAdapter;
    const RealDefiLlama = tvlAdapters.DefiLlamaTvlAdapter;
    coingecko = jest
      .spyOn(priceAdapters, "CoinGeckoPriceAdapter")
      .mockImplementation((...args: ConstructorParameters<typeof RealCoinGecko>) => new RealCoinGecko(...args));
    defillama = jest
      .spyOn(tvlAdapters, "DefiLlamaTvlAdapter")
      .mockImplementation((...args: ConstructorParameters<typeof RealDefiLlama>) => new RealDefiLlama(...args));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetSourceRegistry();
  });

  it("returns the same registry instance on repeated calls", () => {
    const first = getSourceRegistry(env());
    const second = getSourceRegistry(env());
    expect(second).toBe(first);
  });

  it("constructs adapters once across many ticks", () => {
    for (let tick = 0; tick < 10; tick++) {
      getSourceRegistry(env()).forFeed("price");
    }
    expect(coingecko).toHaveBeenCalledTimes(1);
    expect(defillama).toHaveBeenCalledTimes(1);
  });

  it("rebuilds when the source configuration changes", () => {
    const first = getSourceRegistry(env());
    const reloaded = getSourceRegistry(env({ KRAKEN_ENABLED: "false" }));
    expect(reloaded).not.toBe(first);
    expect(reloaded.forFeed("price").map((a) => a.id)).not.toContain("kraken");
    expect(getSourceRegistry(env({ KRAKEN_ENABLED: "false" }))).toBe(reloaded);
  });

  it("ignores unrelated environment changes", () => {
    const first = getSourceRegistry(env());
    expect(getSourceRegistry(env({ UNRELATED_FLAG: "1" }))).toBe(first);
  });

  it("rebuilds after resetSourceRegistry()", () => {
    const first = getSourceRegistry(env());
    resetSourceRegistry();
    expect(getSourceRegistry(env())).not.toBe(first);
  });

  it("leaves createSourceRegistry building a fresh registry each call", () => {
    expect(createSourceRegistry(env())).not.toBe(createSourceRegistry(env()));
  });
});
