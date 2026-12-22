import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { SourceBootstrapService } from "../bootstrap/source-bootstrap.service";
import { BUILT_IN_ORACLE_CONFIG } from "../config/oracle-feed-config";
import { FixedWindowLimiter, operatorRateLimitsFromEnv } from "./actor-rate-limiter";
import { OperatorAuthenticator, generateOperatorKey } from "./operator-identity";
import { OracleAdminController } from "./oracle-admin.controller";
import { OracleAuditLog } from "./oracle-audit";
import { CONTROL_ACTIONS, ControlAction, OracleControlRegistry, missingControlParams } from "./oracle-control.registry";
import {
  ControlParamsInterceptor,
  ORACLE_OPERATOR_LIMITER,
  ORACLE_OPERATOR_RATE_LIMITS,
  OracleAuditInterceptor,
  OracleOperatorGuard,
} from "./oracle-operator.guard";

const admin = generateOperatorKey("admin-1", "ada", "oracle:admin");
const FEED = "/api/v1/oracle/admin/feeds/stablecoin-depeg";
const SOURCE = `${FEED}/sources/coingecko-usdc`;
const future = () => new Date(Date.now() + 60_000).toISOString();

/** One valid request for every action that has required parameters. */
const VALID: Array<[ControlAction, "put" | "post", string, () => Record<string, unknown>]> = [
  [
    "feeds.upsert",
    "put",
    FEED,
    () => ({ coverageType: "StablecoinDepeg", trustMode: "single_source", sources: BUILT_IN_ORACLE_CONFIG.feeds[0].sources }),
  ],
  ["quorum.update", "put", `${FEED}/quorum`, () => ({ minSources: 1 })],
  ["feeds.pause", "post", `${FEED}/pause`, () => ({ reason: "incident" })],
  ["quarantine.override", "put", `${SOURCE}/quarantine`, () => ({ action: "quarantine", reason: "bad data" })],
  ["manual_override.set", "put", `${FEED}/override`, () => ({ value: 1, reason: "drill", expiresAt: future() })],
];

const MISSING = VALID.flatMap(([action, method, path, body]) =>
  CONTROL_ACTIONS[action].requiredParams.map((param) => ({ action, param, method, path, body }))
);

describe("control action parameters", () => {
  let app: INestApplication;
  const audit = new OracleAuditLog({ write: () => undefined });
  const bootstrapSource = jest.fn(async () => ({ status: "warm" }));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OracleAdminController],
      providers: [
        { provide: OperatorAuthenticator, useValue: new OperatorAuthenticator([admin.credential]) },
        {
          provide: ORACLE_OPERATOR_RATE_LIMITS,
          useValue: operatorRateLimitsFromEnv({ ORACLE_OPERATOR_WRITE_LIMIT_PER_MIN: "1000" }),
        },
        { provide: ORACLE_OPERATOR_LIMITER, useValue: new FixedWindowLimiter() },
        { provide: OracleAuditLog, useValue: audit },
        { provide: SourceBootstrapService, useValue: { bootstrapSource } },
        {
          provide: OracleControlRegistry,
          useValue: new OracleControlRegistry(BUILT_IN_ORACLE_CONFIG, { network: "testnet" }),
        },
        OracleOperatorGuard,
        OracleAuditInterceptor,
        ControlParamsInterceptor,
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });
  afterAll(() => app.close());

  const send = (method: "put" | "post", path: string, body?: object) => {
    const req = request(app.getHttpServer())[method](path).set("Authorization", `Bearer ${admin.token}`);
    return body ? req.send(body) : req;
  };

  it("covers every action that declares required parameters", () => {
    const declared = Object.entries(CONTROL_ACTIONS).filter(([, spec]) => spec.requiredParams.length > 0);
    expect(VALID.map(([action]) => action).sort()).toEqual(declared.map(([action]) => action).sort());
  });

  it.each(MISSING)("$action without $param returns 400 naming it", async ({ action, param, method, path, body }) => {
    const incomplete = body();
    delete incomplete[param];
    const res = await send(method, path, incomplete);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: "MISSING_PARAMETER", issues: [`${param}: Required`] });
    expect(res.body.error).toContain(param);
    expect(audit.list(1)[0]).toMatchObject({ action, outcome: "failure", statusCode: 400 });
  });

  // Fails if a body schema requires a parameter the registry does not declare.
  it.each(VALID)("%s succeeds with only its declared parameters", async (action, method, path, body) => {
    const required: readonly string[] = CONTROL_ACTIONS[action].requiredParams;
    const minimal = Object.fromEntries(Object.entries(body()).filter(([key]) => required.includes(key)));
    // trustMode is optional in the request, but testnet validation wants one for this feed.
    if (action === "feeds.upsert") minimal.trustMode = "single_source";
    expect((await send(method, path, minimal)).status).toBe(200);
  });

  it("parameterless actions work with an empty or absent body", async () => {
    for (const body of [undefined, {}]) {
      expect((await send("post", `${FEED}/resume`, body)).status).toBe(200);
      expect((await send("post", `${SOURCE}/bootstrap`, body)).status).toBe(200);
    }
    expect(bootstrapSource).toHaveBeenCalledTimes(2);
  });

  it("treats null and non-object bodies as missing, but not falsy values", () => {
    expect(missingControlParams("feeds.pause", { reason: null })).toEqual(["reason"]);
    expect(missingControlParams("feeds.pause", undefined)).toEqual(["reason"]);
    expect(missingControlParams("quorum.update", { minSources: 0 })).toEqual([]);
  });
});
