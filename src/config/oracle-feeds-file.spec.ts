import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OracleConfigInvalidError, assertOracleConfigAtStartup } from "../oracle/config/oracle-config.startup";
import { validateEnv } from "./env.schema";

describe("ORACLE_FEEDS_FILE", () => {
  it.each([undefined, "", "   "])("treats %p as not configured and keeps the built-in feeds", (value) => {
    expect(validateEnv({ ORACLE_FEEDS_FILE: value }).ORACLE_FEEDS_FILE).toBeUndefined();
    expect(assertOracleConfigAtStartup({ ORACLE_FEEDS_FILE: value }).origin).toBe("built-in defaults");
  });

  it.each(["/etc/refract/oracle-feeds.json", "./feeds.json", "C:\\refract\\feeds.json", "/run/secrets/feeds"])(
    "accepts the path %p",
    (value) => {
      expect(validateEnv({ ORACLE_FEEDS_FILE: ` ${value} ` }).ORACLE_FEEDS_FILE).toBe(value);
    }
  );

  it.each([
    ['{"version":1,"feeds":[]}', /ORACLE_FEEDS_FILE.*inline JSON/],
    ["https://example.com/feeds.json", /ORACLE_FEEDS_FILE.*URL/],
    ["/etc/refract/", /ORACLE_FEEDS_FILE.*directory/],
    ["/etc/a\n/b.json", /ORACLE_FEEDS_FILE.*control characters/],
  ])("rejects the malformed value %p, naming the variable", (value, message) => {
    expect(() => validateEnv({ ORACLE_FEEDS_FILE: value })).toThrow(message);
    expect(() => assertOracleConfigAtStartup({ ORACLE_FEEDS_FILE: value })).toThrow(OracleConfigInvalidError);
    expect(() => assertOracleConfigAtStartup({ ORACLE_FEEDS_FILE: value })).toThrow(message);
  });

  it("loads the configured file at startup", () => {
    const dir = mkdtempSync(join(tmpdir(), "refract-feeds-"));
    try {
      const file = join(dir, "feeds.json");
      const feed = {
        id: "depeg",
        coverageType: "StablecoinDepeg",
        trustMode: "single_source",
        sources: [{ id: "a", adapter: "coingecko", params: { coinId: "usd-coin" } }],
      };
      writeFileSync(file, JSON.stringify({ version: 1, feeds: [feed] }));
      const loaded = assertOracleConfigAtStartup({ ORACLE_FEEDS_FILE: ` ${file} ` });
      expect(loaded.origin).toBe(`file ${file}`);
      expect(loaded.config.feeds.map((f) => f.id)).toEqual(["depeg"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
