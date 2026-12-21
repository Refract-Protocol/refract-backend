import { envSchema, validateEnv } from "./env.schema";

describe("envSchema SANDBOX_MODE", () => {
  it("defaults to false when unset", () => {
    expect(validateEnv({}).SANDBOX_MODE).toBe(false);
  });

  it.each([
    ["true", true],
    ["false", false],
    ["TRUE", true],
    [" False ", false],
  ])("parses %j as %s", (raw, expected) => {
    expect(validateEnv({ SANDBOX_MODE: raw }).SANDBOX_MODE).toBe(expected);
  });

  it.each(["1", "yes", "", "sandbox"])("rejects %j", (raw) => {
    const result = envSchema.safeParse({ SANDBOX_MODE: raw });
    expect(result.success).toBe(false);
    expect(result.success ? [] : result.error.issues.map((i) => i.path.join("."))).toContain("SANDBOX_MODE");
  });
});
