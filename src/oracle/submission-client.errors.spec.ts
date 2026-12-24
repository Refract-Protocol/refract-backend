import { generateKeyPairSync } from "node:crypto";
import { RefractSubmissionClient, SubmissionRejectedError } from "../../sdk/submission-client";

const { privateKey } = generateKeyPairSync("ed25519");
const client = new RefractSubmissionClient({
  baseUrl: "https://api.example",
  providerId: "acme",
  privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

describe("RefractSubmissionClient.submit", () => {
  const fetchMock = jest.spyOn(globalThis, "fetch");
  afterEach(() => fetchMock.mockReset());
  afterAll(() => fetchMock.mockRestore());

  const submit = () => client.submit({ coverageType: "StablecoinDepeg" as never, value: "0.9998" });
  const failure = () => submit().then(() => undefined, (error: unknown) => error);

  it("throws SubmissionRejectedError with the status and parsed body on a 400", async () => {
    const body = { code: "BAD_VALUE", error: "value is malformed", issues: ["value"] };
    fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status: 400 }));
    const error = await failure();
    expect(error).toBeInstanceOf(SubmissionRejectedError);
    expect(error).toMatchObject({ status: 400, code: "BAD_VALUE", message: "value is malformed", body });
  });

  it.each([
    ["<h1>Bad Gateway</h1>", "<h1>Bad Gateway</h1>"],
    ["", undefined],
    ["null", null],
  ])("handles the non-object error body %p", async (text, body) => {
    fetchMock.mockResolvedValue(new Response(text, { status: 502 }));
    const error = (await failure()) as SubmissionRejectedError;
    expect(error).toBeInstanceOf(SubmissionRejectedError);
    expect(error).toMatchObject({ status: 502, code: undefined, message: "Submission failed with HTTP 502" });
    expect(error.body).toEqual(body);
  });

  it("does not wrap transport failures", async () => {
    const cause = new TypeError("fetch failed");
    fetchMock.mockRejectedValue(cause);
    expect(await failure()).toBe(cause);
  });

  it("still resolves with the parsed body on success", async () => {
    fetchMock.mockResolvedValue(new Response('{"accepted":true}', { status: 201 }));
    await expect(submit()).resolves.toEqual({ accepted: true });
    fetchMock.mockResolvedValue(new Response("", { status: 200 }));
    await expect(submit()).resolves.toBeUndefined();
  });
});
