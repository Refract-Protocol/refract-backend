import type { PolicyService } from "../policy/policy.service";
import type { ClaimSettlementService } from "./claim-settlement.service";
import { ClaimRepository } from "./claim.repository";
import { ClaimService } from "./claim.service";

function buildService(claimRepository?: Pick<ClaimRepository, "getClaimStats">) {
  const policyService = { listActive: jest.fn().mockReturnValue([{ id: "p1" }, { id: "p2" }]) };
  const settlement = { isConfigured: jest.fn().mockReturnValue(true) };
  return new ClaimService(
    policyService as unknown as PolicyService,
    {} as never,
    settlement as unknown as ClaimSettlementService,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined,
    undefined,
    undefined,
    claimRepository as ClaimRepository | undefined,
  );
}

describe("ClaimService.getStats", () => {
  it("reads processed count and payout total from the repository aggregate", async () => {
    const claimRepository = {
      getClaimStats: jest.fn().mockResolvedValue({ processedClaims: 42, totalPayout: "99000000000" }),
    };
    const stats = await buildService(claimRepository).getStats();

    expect(claimRepository.getClaimStats).toHaveBeenCalledTimes(1);
    expect(stats).toEqual({
      activePolicies: 2,
      processedClaims: 42,
      totalPayout: "99000000000",
      settlementConfigured: true,
      deadLetterClaims: 0,
      settlementRetries: 0,
    });
  });

  it("does not load claim rows through the repository", async () => {
    // Mock every repository method so any row-fetching call is detected.
    const methods = Object.getOwnPropertyNames(ClaimRepository.prototype).filter((name) => name !== "constructor");
    const claimRepository = Object.fromEntries(methods.map((name) => [name, jest.fn()])) as Record<string, jest.Mock>;
    claimRepository.getClaimStats.mockResolvedValue({ processedClaims: 0, totalPayout: "0" });

    await buildService(claimRepository as unknown as ClaimRepository).getStats();

    expect(claimRepository.getClaimStats).toHaveBeenCalledTimes(1);
    for (const name of methods.filter((m) => m !== "getClaimStats")) {
      expect(claimRepository[name]).not.toHaveBeenCalled();
    }
  });

  it("falls back to in-process counters when no repository is wired", async () => {
    await expect(buildService().getStats()).resolves.toMatchObject({ processedClaims: 0, totalPayout: "0" });
  });
});
