import { logWarning } from '../../common/logger';
import { recordAuditFailure } from '../../common/metrics';
import { OracleAuditLogger } from './oracle-audit';

jest.mock('../../common/logger', () => ({
  logWarning: jest.fn(),
}));

jest.mock('../../common/metrics', () => ({
  recordAuditFailure: jest.fn(),
}));

describe('OracleAuditLogger', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('logs a warning and increments the failure counter when the audit store throws', async () => {
    const auditStore = {
      write: jest.fn().mockRejectedValue(new Error('audit sink unavailable')),
    };

    const logger = new OracleAuditLogger(auditStore as any);

    await expect(
      logger.record({
        action: 'oracle.admin.update',
        actor: 'admin-123',
        details: { oracleId: 'oracle-1' },
      }),
    ).resolves.toBeUndefined();

    expect(logWarning).toHaveBeenCalledWith(
      expect.stringContaining('oracle.admin.update'),
      expect.objectContaining({
        action: 'oracle.admin.update',
        actor: 'admin-123',
      }),
    );
    expect(recordAuditFailure).toHaveBeenCalledTimes(1);
  });
});
