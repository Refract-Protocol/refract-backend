import { DatabaseService } from "../db/database.service";
import {
  ClaimSettlementRepository,
  InvalidAttemptNumberError,
  SettlementAttemptUpsert,
} from "./claim-settlement.repository";

const attempt = (attemptCount: number, policyId = "policy-1"): SettlementAttemptUpsert => ({
  policyId,
  holder: "GHOLDER",
  attemptCount,
  errorHistory: [],
});

describe("ClaimSettlementRepository.recordAttemptsBatch", () => {
  const query = jest.fn();
  const repository = new ClaimSettlementRepository({ query } as unknown as DatabaseService);

  beforeEach(() => query.mockReset().mockResolvedValue({ rows: [] }));

  it.each([0, -1, 1.5, NaN])("rejects attempt number %p without writing", async (attemptCount) => {
    await expect(repository.recordAttemptsBatch([attempt(attemptCount)])).rejects.toThrow(InvalidAttemptNumberError);
    expect(query).not.toHaveBeenCalled();
  });

  it("names the offending policy and writes none of the batch", async () => {
    await expect(
      repository.recordAttemptsBatch([attempt(1, "policy-good"), attempt(-1, "policy-bad")]),
    ).rejects.toThrow("Invalid settlement attempt number -1 for policy policy-bad: must be an integer >= 1");
    expect(query).not.toHaveBeenCalled();
  });

  it("writes attempts numbered from 1", async () => {
    await repository.recordAttemptsBatch([attempt(1), attempt(2, "policy-2")]);
    expect(query).toHaveBeenCalledTimes(1);
    const values = query.mock.calls[0][1] as unknown[];
    expect([values[2], values[9]]).toEqual([1, 2]);
  });
});
