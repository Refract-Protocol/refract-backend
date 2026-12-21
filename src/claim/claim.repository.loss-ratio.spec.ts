import { ClaimRepository } from './claim.repository';
import { computeLossRatio } from '../analytics/loss-ratio';
import type { DatabaseService } from '../db/database.service';

function repoReturning(rows: unknown[]) {
  const query = jest.fn().mockResolvedValue({ rows });
  const repo = new ClaimRepository({ query } as unknown as DatabaseService);
  return { repo, query };
}

describe('ClaimRepository loss ratio aggregate', () => {
  it('computes totals with one grouped SQL aggregate instead of loading claim rows', async () => {
    const { repo, query } = repoReturning([]);
    await repo.getLossRatioAggregates();

    expect(query).toHaveBeenCalledTimes(1);
    const sql: string = query.mock.calls[0][0];
    expect(sql).toMatch(/SUM\(amount\)/);
    expect(sql).toMatch(/SUM\(payout\)/);
    expect(sql).toMatch(/GROUP BY coverage_type/);
    expect(sql).toMatch(/status = 'settled'/);
  });

  it('parses NUMERIC text sums into bigint without precision loss', async () => {
    const huge = '123456789012345678901234567890';
    const { repo } = repoReturning([
      { coverage_type: 'market_crash', premium_collected: huge, claims_paid: '0' },
      { coverage_type: 'flight_delay', premium_collected: null, claims_paid: '10000000' },
    ]);

    await expect(repo.getLossRatioAggregates()).resolves.toEqual([
      { coverageType: 'market_crash', premiumCollected: BigInt(huge), claimsPaid: 0n },
      { coverageType: 'flight_delay', premiumCollected: 0n, claimsPaid: 10000000n },
    ]);
  });

  it('produces the same report as computeLossRatio over the same aggregates', async () => {
    const { repo } = repoReturning([
      { coverage_type: 'flight_delay', premium_collected: '30000000', claims_paid: '10000000' },
      { coverage_type: 'stablecoin_depeg', premium_collected: '10000000000', claims_paid: '2500000000' },
      { coverage_type: 'market_crash', premium_collected: '0', claims_paid: '1000000000' },
    ]);

    const report = await repo.getLossRatioReport();
    expect(report).toEqual(
      computeLossRatio([
        { coverageType: 'flight_delay', premiumCollected: 30000000n, claimsPaid: 10000000n },
        { coverageType: 'stablecoin_depeg', premiumCollected: 10000000000n, claimsPaid: 2500000000n },
        { coverageType: 'market_crash', premiumCollected: 0n, claimsPaid: 1000000000n },
      ]),
    );
    expect(report.byCoverageType.find((l) => l.coverageType === 'market_crash')?.lossRatioBps).toBeNull();
    expect(report.byCoverageType.find((l) => l.coverageType === 'flight_delay')?.lossRatioBps).toBe(3333);
  });
});
