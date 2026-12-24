import { generateKeyPairSync } from "node:crypto";
import {
  RefractSubmissionClient,
  type SignedSubmission,
  type SubmissionRequest,
  type SubmissionResponse,
} from "../../sdk/submission-client";

/** Compile-time equality check: fails type-checking if A and B differ. */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;

describe("SDK submission client exported types", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const client = new RefractSubmissionClient({
    baseUrl: "http://sdk.test",
    providerId: "acme",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  });

  afterEach(() => jest.restoreAllMocks());

  it("types sign() as the exported request shape", () => {
    assertType<Equals<SubmissionRequest, SignedSubmission>>();
    assertType<Equals<ReturnType<RefractSubmissionClient["sign"]>, SubmissionRequest>>();

    const signed: SubmissionRequest = client.sign({ coverageType: "StablecoinDepeg", value: "0.9998" });
    expect(Object.keys(signed).sort()).toEqual(
      ["coverage_type", "nonce", "observed_at", "provider_id", "signature", "unit", "value"],
    );
  });

  it("types submit() as resolving to the exported response shape", async () => {
    assertType<Equals<Awaited<ReturnType<RefractSubmissionClient["submit"]>>, SubmissionResponse>>();

    // Body matches what OracleSubmissionsController returns on success.
    const body: SubmissionResponse = {
      accepted: true,
      providerId: "acme",
      coverageType: "StablecoinDepeg",
      observedAt: "2026-01-01T00:00:00.000Z",
      nonce: "n1",
    };
    jest.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(body), { status: 201, headers: { "content-type": "application/json" } }),
    );

    const result = await client.submit({ coverageType: "StablecoinDepeg", value: "0.9998" });
    expect(result).toEqual(body);
    expect(result.accepted).toBe(true);
  });
});
