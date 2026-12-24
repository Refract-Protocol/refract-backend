import { ConflictException } from '@nestjs/common';
import { DisputeService } from './dispute.service';

describe('DisputeService', () => {
  let service: DisputeService;
  let disputeRepository: { findOne: jest.Mock; save: jest.Mock };

  beforeEach(() => {
    disputeRepository = {
      findOne: jest.fn(),
      save: jest.fn(),
    };
    service = new DisputeService(disputeRepository as any);
  });

  describe('resolve', () => {
    it('throws a 409 ConflictException when the dispute is already resolved', async () => {
      const disputeId = 'dispute-123';
      disputeRepository.findOne.mockResolvedValue({
        id: disputeId,
        status: 'resolved',
      });

      await expect(
        service.resolve(disputeId, { resolution: 'refund' } as any),
      ).rejects.toThrow(ConflictException);

      await expect(
        service.resolve(disputeId, { resolution: 'refund' } as any),
      ).rejects.toThrow(
        new ConflictException(
          `Dispute ${disputeId} cannot be resolved because it is already resolved`,
        ),
      );

      expect(disputeRepository.save).not.toHaveBeenCalled();
    });
  });
});
