import { HttpException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AppConfig } from "../../config/configuration";
import { OPS_AUTH_ERROR_CODES, extractOpsBearerToken } from "../admin-auth";
import { OpsAuthGuard } from "./ops-auth.guard";
import { OpsTokenGuard } from "./ops-token.guard";

const TOKEN = "ops-secret-token";

function buildContext(headers: Record<string, string | string[] | undefined> = {}) {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers, method: "GET", path: "/ops/anything" }),
    }),
  } as never;
}

function captureError(fn: () => unknown): HttpException {
  try {
    fn();
  } catch (error) {
    return error as HttpException;
  }
  throw new Error("expected guard to reject");
}

function bodyCode(error: HttpException): unknown {
  return (error.getResponse() as { code?: unknown }).code;
}

describe("extractOpsBearerToken", () => {
  it.each([
    ["missing header", {}],
    ["empty header", { authorization: "" }],
    ["lowercase scheme", { authorization: `bearer ${TOKEN}` }],
    ["uppercase scheme", { authorization: `BEARER ${TOKEN}` }],
    ["double space", { authorization: `Bearer  ${TOKEN}` }],
    ["tab separator", { authorization: `Bearer\t${TOKEN}` }],
    ["trailing whitespace", { authorization: `Bearer ${TOKEN} ` }],
    ["token without scheme", { authorization: TOKEN }],
    ["other scheme", { authorization: `Basic ${TOKEN}` }],
    ["repeated header", { authorization: [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`] }],
    ["wrong header name", { "x-ops-token": `Bearer ${TOKEN}` }],
  ])("returns null for %s", (_label, headers) => {
    expect(extractOpsBearerToken(headers)).toBeNull();
  });

  it("returns the token for the documented form", () => {
    expect(extractOpsBearerToken({ authorization: `Bearer ${TOKEN}` })).toBe(TOKEN);
  });
});

describe("OpsTokenGuard", () => {
  const guard = new OpsTokenGuard();
  const original = process.env.OPS_API_TOKEN;

  beforeEach(() => {
    process.env.OPS_API_TOKEN = TOKEN;
  });

  afterAll(() => {
    if (original === undefined) delete process.env.OPS_API_TOKEN;
    else process.env.OPS_API_TOKEN = original;
  });

  it("accepts the documented header", () => {
    expect(guard.canActivate(buildContext({ authorization: `Bearer ${TOKEN}` }))).toBe(true);
  });

  it("rejects a missing header with 401 and a machine-readable code", () => {
    const error = captureError(() => guard.canActivate(buildContext()));
    expect(error).toBeInstanceOf(UnauthorizedException);
    expect(error.getStatus()).toBe(401);
    expect(bodyCode(error)).toBe(OPS_AUTH_ERROR_CODES.required);
  });

  it.each(["bearer", "BEARER", "BeArEr"])("rejects the %s scheme casing", (scheme) => {
    const error = captureError(() => guard.canActivate(buildContext({ authorization: `${scheme} ${TOKEN}` })));
    expect(error.getStatus()).toBe(401);
    expect(bodyCode(error)).toBe(OPS_AUTH_ERROR_CODES.required);
  });

  it("rejects a well-formed header with the wrong token", () => {
    const error = captureError(() => guard.canActivate(buildContext({ authorization: "Bearer wrong" })));
    expect(error.getStatus()).toBe(401);
    expect(bodyCode(error)).toBe(OPS_AUTH_ERROR_CODES.invalid);
  });

  it("fails closed with 503 when OPS_API_TOKEN is unset", () => {
    delete process.env.OPS_API_TOKEN;
    const error = captureError(() => guard.canActivate(buildContext({ authorization: `Bearer ${TOKEN}` })));
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(bodyCode(error)).toBe(OPS_AUTH_ERROR_CODES.notConfigured);
  });
});

describe("OpsAuthGuard shares the header contract", () => {
  function buildGuard(adminApiKey: string) {
    const values: Record<string, unknown> = { adminApiKey, communityApiKeys: [] };
    const configService = { get: jest.fn((key: string) => values[key]) };
    return new OpsAuthGuard(configService as unknown as ConfigService<AppConfig, true>);
  }

  it("accepts the documented header", () => {
    expect(buildGuard(TOKEN).canActivate(buildContext({ authorization: `Bearer ${TOKEN}` }))).toBe(true);
  });

  it("rejects wrong casing and missing headers with OPS_AUTH_REQUIRED", () => {
    const guard = buildGuard(TOKEN);
    for (const headers of [{}, { authorization: `bearer ${TOKEN}` }]) {
      const error = captureError(() => guard.canActivate(buildContext(headers)));
      expect(error.getStatus()).toBe(401);
      expect(bodyCode(error)).toBe(OPS_AUTH_ERROR_CODES.required);
    }
  });

  it("rejects an unknown token with OPS_AUTH_INVALID", () => {
    const error = captureError(() => buildGuard(TOKEN).canActivate(buildContext({ authorization: "Bearer nope" })));
    expect(bodyCode(error)).toBe(OPS_AUTH_ERROR_CODES.invalid);
  });

  it("fails closed with 503 when unconfigured", () => {
    const error = captureError(() => buildGuard("").canActivate(buildContext({ authorization: `Bearer ${TOKEN}` })));
    expect(error.getStatus()).toBe(503);
    expect(bodyCode(error)).toBe(OPS_AUTH_ERROR_CODES.notConfigured);
  });
});
