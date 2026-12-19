# Refract Submission SDK

Minimal client for `POST /api/v1/oracle/submissions` — signs each reading
with the provider's Ed25519 private key over the canonical payload. See
[`docs/oracle-submissions.md`](../docs/oracle-submissions.md) for provider
registration and the full submission protocol. Requires Node 18+ (global
`fetch`).

## Usage

```ts
import {
  RefractSubmissionClient,
  SubmissionRejectedError,
} from "@refract/sdk"; // or "./submission-client" when using the source directly

const client = new RefractSubmissionClient({
  baseUrl: "https://api.refract.example", // no trailing slash
  providerId: "YOUR_PROVIDER_ID", // as registered in ORACLE_SUBMISSION_PROVIDERS
  privateKeyPem: "YOUR_PRIVATE_KEY_PEM", // PKCS#8 PEM-encoded Ed25519 key; load from a secret store, never hardcode
});

try {
  const result = await client.submit({
    coverageType: "StablecoinDepeg",
    value: "0.9998", // canonical decimal string, never a JS number
    unit: "USD", // optional
    observedAt: new Date(), // optional; defaults to now
    nonce: "YOUR_BASE64URL_NONCE", // optional; defaults to 16 random bytes, base64url-encoded
  });
  console.log(result);
} catch (err) {
  if (err instanceof SubmissionRejectedError) {
    console.error(err.status, err.code, err.message);
  } else {
    throw err;
  }
}
```

`submit(reading)` signs and POSTs the reading, resolving with the parsed
response body (`Promise<unknown>`) on success.

### Errors

`submit` can throw:

- `SubmissionRejectedError` — on any non-2xx response. It carries `status`
  (the HTTP status), `code` (when the server provided one), and a `message`
  taken from the response body's `error`/`message` field, or
  `Submission failed with HTTP <status>` when the body has neither.
- Errors from `createPrivateKey` — if `privateKeyPem` is not a valid
  PKCS#8 PEM-encoded Ed25519 key.
- Errors from `fetch` — on network failures (DNS, connection refused,
  timeouts, etc.).

### Signing without sending

To sign a reading without sending it (for tests or offline signing), call
`client.sign(reading)` instead — it returns a `SignedSubmission` without
making a network request:

```ts
const signed = client.sign({
  coverageType: "StablecoinDepeg",
  value: "0.9998",
});
// signed: {
//   provider_id: string;
//   coverage_type: string;
//   value: string;
//   unit: string | null;
//   observed_at: string;
//   nonce: string;
//   signature: string;
// }
```

`observedAt` defaults to the current time and `nonce` defaults to 16 random
bytes, base64url-encoded.