import type { DatabaseService } from "../db/database.service";
import { ClaimRepository } from "./claim.repository";

function buildRepository(row: Record<string, unknown> | undefined) {
  const db = { query: jest.fn().mockResolvedValue({ rows: row ? [row] : [] }) };
  return { db, repository: new ClaimRepository(db as unknown as DatabaseService) };
}

describe("ClaimRepository.getClaimStats", () => {
  it("issues a single aggregate query and never selects claim rows", async () => {
    const { db, repository } = buildRepository({ processed_claims: "3", total_payout: "15000000000" });

    await expect(repository.getClaimStats()).resolves.toEqual({
      processedClaims: 3,
      totalPayout: "15000000000",
    });

    expect(db.query).toHaveBeenCalledTimes(1);
    const sql = String(db.query.mock.calls[0][0]);
    expect(sql).toMatch(/COUNT\(\*\)/);
    expect(sql).toMatch(/SUM\(payout_amount\)/);
    expect(sql).not.toMatch(/SELECT\s+\*/i);
    expect(sql).not.toMatch(/\b(LIMIT|OFFSET)\b/i);
  });

  it("keeps payout totals beyond Number.MAX_SAFE_INTEGER exact", async () => {
    const huge = "123456789012345678901234567890";
    const { repository } = buildRepository({ processed_claims: 1, total_payout: huge });
    await expect(repository.getClaimStats()).resolves.toMatchObject({ totalPayout: huge });
  });

  it("reports zeros for an empty claims table", async () => {
    const { repository } = buildRepository(undefined);
    await expect(repository.getClaimStats()).resolves.toEqual({ processedClaims: 0, totalPayout: "0" });
  });
});
