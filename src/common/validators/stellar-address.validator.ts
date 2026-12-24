import { registerDecorator, ValidationArguments, ValidationOptions } from 'class-validator';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Normalizes a candidate StrKey value: trims surrounding whitespace and
 * uppercases it, since StrKey is base32 and therefore case-insensitive.
 */
export function normalizeStrKey(value: string): string {
  return value.trim().toUpperCase();
}

/**
 * Computes the CRC16-XModem checksum used by Stellar StrKey encoding.
 */
function crc16Xmodem(data: Uint8Array): number {
  let crc = 0x0000;

  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;

    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }

  return crc & 0xffff;
}

/**
 * Decodes a base32 string (RFC 4648, no padding) into bytes.
 * Returns null when the input contains characters outside the base32 alphabet
 * or has an invalid length.
 */
function base32Decode(input: string): Uint8Array | null {
  if (input.length === 0) {
    return null;
  }

  const bytes: number[] = [];
  let buffer = 0;
  let bitsLeft = 0;

  for (let i = 0; i < input.length; i++) {
    const index = BASE32_ALPHABET.indexOf(input[i]);
    if (index === -1) {
      return null;
    }

    buffer = (buffer << 5) | index;
    bitsLeft += 5;

    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      bytes.push((buffer >> bitsLeft) & 0xff);
    }
  }

  // Leftover bits must be zero padding.
  if (bitsLeft > 0 && (buffer & ((1 << bitsLeft) - 1)) !== 0) {
    return null;
  }

  return Uint8Array.from(bytes);
}

/**
 * Performs a full local StrKey decode and verification:
 * - 56 characters long
 * - starts with the expected version prefix
 * - valid base32 alphabet
 * - version byte matches the expected prefix
 * - 32-byte payload
 * - CRC16-XModem checksum matches the trailing two bytes
 */
function decodeAndVerifyStrKey(candidate: string, prefix: string): boolean {
  if (candidate.length !== 56) {
    return false;
  }

  if (!candidate.startsWith(prefix)) {
    return false;
  }

  if (!/^[A-Z2-7]+$/.test(candidate)) {
    return false;
  }

  const decoded = base32Decode(candidate);
  if (decoded === null) {
    return false;
  }

  // 1 version byte + 32 payload bytes + 2 checksum bytes = 35 bytes.
  if (decoded.length !== 35) {
    return false;
  }

  const versionByte = decoded[0];
  const payload = decoded.subarray(1, 33);
  const checksum = (decoded[33] << 8) | decoded[34];

  const expectedVersion = BASE32_ALPHABET.indexOf(prefix);
  if (versionByte !== expectedVersion) {
    return false;
  }

  if (payload.length !== 32) {
    return false;
  }

  const computed = crc16Xmodem(decoded.subarray(0, 33));
  return computed === checksum;
}

/**
 * Shared validation logic for Stellar StrKey encoded values.
 *
 * StrKey encodes a version byte, the raw payload and a CRC16-XModem checksum
 * using base32. Validation is performed purely locally: the version byte,
 * base32 encoding, payload length and checksum are all verified.
 */
function validateStrKey(
  value: unknown,
  prefix: string,
  _args: ValidationArguments,
): boolean {
  if (typeof value !== 'string') {
    return false;
  }

  const candidate = normalizeStrKey(value);

  return decodeAndVerifyStrKey(candidate, prefix);
}

function buildMessage(value: unknown, expected: string): string {
  if (typeof value !== 'string') {
    return `${expected} must be a string`;
  }

  if (normalizeStrKey(value).length !== 56) {
    return `${expected} must be exactly 56 characters long`;
  }

  return `${expected} is not a valid Stellar ${expected.toLowerCase()} (bad version byte or checksum)`;
}

function registerStrKeyValidator(
  expected: string,
  prefix: string,
  validationOptions?: ValidationOptions,
) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: `is${expected.replace(/[^A-Za-z]/g, '')}`,
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown, args: ValidationArguments): boolean {
          return validateStrKey(value, prefix, args);
        },
        defaultMessage(args: ValidationArguments): string {
          return buildMessage(args.value, expected);
        },
      },
    });
  };
}

/**
 * Validates a Stellar ed25519 public key (`G...`).
 *
 * Muxed accounts (`M...`) are intentionally rejected: they are valid Stellar
 * addresses but are not valid contract-invocation sources, so they cannot be
 * used as the `holder`/`provider` of a Soroban transaction.
 */
export function IsStellarPublicKey(validationOptions?: ValidationOptions) {
  return registerStrKeyValidator('Stellar public key', 'G', validationOptions);
}

/**
 * Validates a Stellar contract id (`C...`).
 */
export function IsStellarContractId(validationOptions?: ValidationOptions) {
  return registerStrKeyValidator('Stellar contract id', 'C', validationOptions);
}

/**
 * Validates a Stellar ed25519 secret seed (`S...`).
 *
 * Intended for configuration validation only; secret seeds must never be
 * accepted from request payloads.
 */
export function IsStellarSecretSeed(validationOptions?: ValidationOptions) {
  return registerStrKeyValidator('Stellar secret seed', 'S', validationOptions);
}
