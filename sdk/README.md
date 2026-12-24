# Refract Submission SDK

Minimal client for `POST /api/v1/oracle/submissions` — signs each reading
with the provider's Ed25519 private key over the canonical payload. See
[`docs/oracle-submissions.md`](../docs/oracle-submissions.md) for provider
registration and the full submission protocol. Requires Node 18+ (global
`fetch`).

## Usage

```ts
import { RefractSubmissionClient } from "./submission-client";

const client = new RefractSubmissionClient({
  baseUrl: "YOUR_URL", // e.g. https://api.refract.example
  providerId: "YOUR_PROVIDER_ID", // as registered in ORACLE_SUBMISSION_PROVIDERS
  privateKeyPem: "YOUR_PRIVATE_KEY_PEM", // PKCS#8 PEM-encoded Ed25519 key; load from a secret store, never hardcode
});

const result = await client.submit({
  coverageType: "StablecoinDepeg",
  value: "0.9998", // canonical decimal string, never a JS number
});
```

`submit` signs and POSTs the reading, resolving with the parsed response body
on success.

### Handling errors

`submit` throws `SubmissionRejectedError` on any non-2xx response:

| Field | Meaning |
|---|---|
| `status` | HTTP status code |
| `code` | Machine-readable code from the response body, or `undefined` |
| `message` | The server's error text, or `Submission failed with HTTP <status>` |
| `body` | Parsed JSON body; raw text if it was not JSON; `undefined` if empty |

A request that never gets a response (DNS failure, refused connection) rejects
with the error thrown by `fetch` instead, so the two cases are easy to tell
apart:

```ts
import { SubmissionRejectedError } from "./submission-client";

try {
  await client.submit({ coverageType: "StablecoinDepeg", value: "0.9998" });
} catch (error) {
  if (error instanceof SubmissionRejectedError) {
    // The backend answered and refused the reading.
    console.error(error.status, error.code, error.body);
  } else {
    // No response: transport failure.
    throw error;
  }
}
```

### Signing without sending

## Handling rejected submissions

```ts
import { RefractSubmissionClient, SubmissionRejectedError } from "./submission-client";

try {
  await client.submit({ coverageType: "StablecoinDepeg", value: "0.9998" });
} catch (err) {
  if (err instanceof SubmissionRejectedError) {
    console.error("Rejected:", err.status, err.code, err.body);
  } else {
    throw err; // transport or other failure
  }
}
```

To sign a reading without sending it (for tests or offline signing), call
`client.sign(reading)` instead — it returns the same signed payload `submit`
would POST, without making a network request.
