import { AxiosInstance } from 'axios';
import { getJsonWithEvidence } from './http-json';
import { runWithCorrelationId } from '../../common/correlation-id.middleware';

describe('getJsonWithEvidence', () => {
  let axiosInstance: jest.Mocked<AxiosInstance>;

  beforeEach(() => {
    axiosInstance = {
      request: jest.fn().mockResolvedValue({
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {},
      }),
    } as unknown as jest.Mocked<AxiosInstance>;
  });

  it('attaches the x-correlation-id header when a correlation id is active', async () => {
    await runWithCorrelationId('test-correlation-id', async () => {
      await getJsonWithEvidence(axiosInstance, 'https://example.com/data');
    });

    expect(axiosInstance.request).toHaveBeenCalledTimes(1);
    const [config] = axiosInstance.request.mock.calls[0];
    expect(config.headers).toEqual(
      expect.objectContaining({ 'x-correlation-id': 'test-correlation-id' }),
    );
  });

  it('does not add an x-correlation-id header when no correlation id is active', async () => {
    await getJsonWithEvidence(axiosInstance, 'https://example.com/data');

    expect(axiosInstance.request).toHaveBeenCalledTimes(1);
    const [config] = axiosInstance.request.mock.calls[0];
    expect(config.headers?.['x-correlation-id']).toBeUndefined();
  });
});