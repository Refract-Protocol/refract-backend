import { HealthService } from './health.service';

describe('HealthService', () => {
  describe('getReadiness', () => {
    it('includes per-dependency status with error detail when one check fails', async () => {
      const failingError = new Error('connection refused');

      const dataSource = {
        query: jest.fn().mockRejectedValue(failingError),
      } as any;

      const oracleService = {
        checkHealth: jest.fn().mockResolvedValue(true),
      } as any;

      const cacheService = {
        ping: jest.fn().mockResolvedValue('PONG'),
      } as any;

      const service = new HealthService(dataSource, oracleService, cacheService);

      const result = await service.getReadiness();

      expect(result.status).toBe('degraded');
      expect(result.checks).toBeDefined();
      expect(result.checks.database).toEqual({
        status: 'error',
        error: expect.any(String),
      });
      expect(result.checks.database.error.length).toBeGreaterThan(0);
      expect(result.checks.oracle).toEqual({ status: 'ok' });
      expect(result.checks.cache).toEqual({ status: 'ok' });
    });
  });
});