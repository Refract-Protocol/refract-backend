import { Logger } from '../common/logger';
import { LeaderElectorService } from './leader-elector.service';

describe('LeaderElectorService', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('logs a warning once when leader election fails with the same error', async () => {
    const elector = new LeaderElectorService();
    const error = new Error('election backend unavailable');

    await elector.electLeader('node-1', 'oracle-leader', async () => {
      throw error;
    });
    await elector.electLeader('node-1', 'oracle-leader', async () => {
      throw error;
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('election backend unavailable'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('node-1'),
    );
  });
});
