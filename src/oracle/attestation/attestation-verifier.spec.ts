import { createHash } from "crypto";
import {
  AttestationSubmission,
  AttestationVerificationContext,
  AttestationVerifierDeps,
  verifyAttestation,
} from "./attestation-verifier";

const reading = { feed: "StablecoinDepeg", value: 0.99 };
const canonicalize = (value: unknown) => JSON.stringify(value);
const payloadHash = createHash("sha256").update(canonicalize(reading)).digest("hex");

const context: AttestationVerificationContext = { expectedNonce: "nonce-1", reading, canonicalize };

const submission: AttestationSubmission = {
  teeType: "aws-nitro",
  quote: Buffer.from("quote").toString("base64"),
  signature: "c2lnbmF0dXJl",
  nonce: "nonce-1",
  payloadHash,
};

function setup() {
  const verifySignature = jest.fn(() => true);
  const parseQuote = jest.fn(() => ({ measurement: "abc123" }));
  const deps: AttestationVerifierDeps = {
    vendorRoots: { "aws-nitro": { id: "root", pem: "pem" } },
    measurementAllowlists: { "aws-nitro": { allowed: new Set(["abc123"]) } },
    verifiers: { "aws-nitro": { teeType: "aws-nitro", parseQuote, verifySignature } },
    policyVersion: "test-policy",
  };
  return { deps, parseQuote, verifySignature };
}

describe("verifyAttestation", () => {
  it("attests a complete submission without changing the success shape", async () => {
    await expect(verifyAttestation(submission, context, setup().deps)).resolves.toEqual({
      tier: "attested",
      attested: true,
      teeType: "aws-nitro",
      measurement: "abc123",
      policyVersion: "test-policy",
    });
  });

  const { signature: _signature, ...withoutSignature } = submission;
  it.each([
    ["absent", withoutSignature],
    ["empty", { ...submission, signature: "" }],
    ["blank", { ...submission, signature: "  " }],
    ["null", { ...submission, signature: null }],
    ["not a string", { ...submission, signature: 42 }],
  ])("fails closed before any cryptographic check when the signature is %s", async (_case, input) => {
    const { deps, parseQuote, verifySignature } = setup();

    await expect(verifyAttestation(input as AttestationSubmission, context, deps)).resolves.toMatchObject({
      tier: "failed",
      attested: false,
      failureReason: "missing-signature",
      detail: expect.stringContaining('"signature"'),
    });
    expect(parseQuote).not.toHaveBeenCalled();
    expect(verifySignature).not.toHaveBeenCalled();
  });

  it("keeps a reading with no attestation at the base tier", async () => {
    await expect(verifyAttestation(undefined, context, setup().deps)).resolves.toMatchObject({
      tier: "base",
      attested: false,
    });
  });
});
