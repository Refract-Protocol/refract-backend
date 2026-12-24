import { SettlementAuthorization } from './settlement-authorization';

describe('SettlementAuthorization', () => {
  const validSignature = '0xvalid-signature';
  const signer = '0xsigner';
  const amount = 1000n;

  const buildAuthorization = (deadline: number): SettlementAuthorization => ({
    signer,
    amount,
    deadline,
    signature: validSignature,
  });

  it('rejects an authorization whose deadline is in the past', () => {
    const now = Date.now();
    const authorization = buildAuthorization(now - 60_000);

    const result = SettlementAuthorization.verify(authorization, {
      expectedSigner: signer,
      expectedAmount: amount,
      now,
    });

    expect(result).toEqual({ authorized: false, reason: 'invalid-signature' });
  });

  it('rejects an authorization whose deadline is exactly at the boundary', () => {
    const now = Date.now();
    const authorization = buildAuthorization(now);

    const result = SettlementAuthorization.verify(authorization, {
      expectedSigner: signer,
      expectedAmount: amount,
      now,
    });

    expect(result).toEqual({ authorized: false, reason: 'invalid-signature' });
  });

  it('authorizes an authorization whose deadline is in the future', () => {
    const now = Date.now();
    const authorization = buildAuthorization(now + 60_000);

    const result = SettlementAuthorization.verify(authorization, {
      expectedSigner: signer,
      expectedAmount: amount,
      now,
    });

    expect(result).toEqual({ authorized: true });
  });
});
