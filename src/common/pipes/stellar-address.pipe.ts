import { ArgumentMetadata, BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { isValidStellarAddress, normalizeStrKey } from '../validators/stellar-address.validator';

/**
 * Validates a Stellar ed25519 public key (`G...`) path parameter before it
 * reaches any service or RPC call.
 *
 * `@Param()` values do not go through DTO validation, so this pipe is applied
 * explicitly to every `:address` route parameter. Muxed accounts (`M...`) are
 * rejected because they are not valid contract-invocation sources.
 *
 * Input is trimmed and uppercased before validation, and the normalized value
 * is returned so downstream code always sees the canonical form.
 */
@Injectable()
export class StellarAddressPipe implements PipeTransform<string, string> {
  transform(value: string, metadata: ArgumentMetadata): string {
    // The parameter's own name, so a route with more than one address says
    // WHICH one was rejected. A form showing the message next to the wrong
    // field, or reading "address is invalid" aloud when the page has three,
    // leaves the user to guess. `data` is undefined only for a bare
    // `@Param()`, where "address" remains the honest description.
    const field = metadata.data ?? 'address';

    if (typeof value !== 'string') {
      throw new BadRequestException(
        `${field} must be exactly 56 characters long (a Stellar public key, starting with G)`,
      );
    }

    const trimmed = normalizeStrKey(value);

    if (trimmed.length !== 56) {
      throw new BadRequestException(
        `${field} must be exactly 56 characters long (a Stellar public key, starting with G)`,
      );
    }

    if (!isValidStellarAddress(trimmed)) {
      throw new BadRequestException(
        `${field} is not a valid Stellar public key (bad version byte or checksum)`,
      );
    }

    return trimmed;
  }
}
