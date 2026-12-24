import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { ClaimController } from "./claim.controller";
import { ClaimResult } from "./claim-result";
import { ClaimService } from "./claim.service";

/**
 * The claim list routes must reject unknown query keys with a 400 that names
 * the key, so a typo such as `limt=5` is not silently served as an unfiltered,
 * default-sized page. No global pipe is installed here: the rejection must
 * come from the controller's own ValidationPipe.
 */
describe("ClaimController list query validation", () => {
  let app: INestApplication;

  const claims: ClaimResult[] = Array.from({ length: 3 }, (_, i) => ({
    policyId: `c${i}`,
    holder: "GALICE",
    processedAt: 1_000 + i,
  })) as unknown as ClaimResult[];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ClaimController],
      providers: [
        {
          provide: ClaimService,
          useValue: {
            getHistoryForHolder: () => claims,
            getRecentSettlements: () => claims,
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(["/api/v1/claims/recent", "/api/v1/claims/holder/GALICE"])(
    "rejects an unknown query key on %s with a 400 naming the key",
    async (path) => {
      const res = await request(app.getHttpServer()).get(path).query({ limt: 5 });

      expect(res.status).toBe(400);
      expect(res.body.message).toEqual(expect.arrayContaining(["property limt should not exist"]));
    },
  );

  it("still accepts and coerces the known keys", async () => {
    const res = await request(app.getHttpServer()).get("/api/v1/claims/recent").query({ limit: "2" });

    expect(res.status).toBe(200);
    expect(res.body.claims).toHaveLength(2);
    expect(res.body.nextCursor).toEqual(expect.any(String));

    const next = await request(app.getHttpServer())
      .get("/api/v1/claims/recent")
      .query({ limit: "2", cursor: res.body.nextCursor });
    expect(next.status).toBe(200);
    expect(next.body.claims).toHaveLength(1);
  });
});
