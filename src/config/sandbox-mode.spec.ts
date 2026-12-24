import configuration, { assertSandboxSafety, isSandboxMode } from "./configuration";
import { validateEnv } from "./env.schema";

describe("SANDBOX_MODE", () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["0", false],
    ["no", false],
    ["off", false],
    ["true", true],
    [" TRUE ", true],
    ["1", true],
    ["yes", true],
    ["on", true],
  ])("parses %p as %p everywhere", (raw, expected) => {
    const env = { SANDBOX_MODE: raw };
    expect(validateEnv(env).SANDBOX_MODE).toBe(expected);
    expect(isSandboxMode(env)).toBe(expected);
  });

  it("rejects an unrecognised value instead of reading it as off", () => {
    expect(() => validateEnv({ SANDBOX_MODE: "ture" })).toThrow(/SANDBOX_MODE must be a boolean/);
    expect(() => isSandboxMode({ SANDBOX_MODE: "ture" })).toThrow(/SANDBOX_MODE must be a boolean/);
  });

  it("reaches the configuration from the validated env", () => {
    delete process.env.DATABASE_URL;
    process.env.SANDBOX_MODE = "true";
    expect(configuration()).toMatchObject({ sandboxMode: true, database: { url: "" } });

    delete process.env.SANDBOX_MODE;
    const config = configuration();
    expect(config.sandboxMode).toBe(false);
    expect(config.database.url).toMatch(/^postgres:/);
  });

  it("is refused in production", () => {
    expect(() => assertSandboxSafety({ SANDBOX_MODE: "true", NODE_ENV: "production" })).toThrow(/not allowed/);
    expect(() => assertSandboxSafety({ NODE_ENV: "production" })).not.toThrow();
  });
});
