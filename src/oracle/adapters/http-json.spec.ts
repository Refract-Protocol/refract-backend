import http from "node:http";
import { AddressInfo, Socket } from "node:net";
import { CoinGeckoAdapter } from "./coingecko.adapter";
import { HorizonAdapter } from "./horizon.adapter";
import { HttpJsonError, destroyHttpJsonAgents, getJsonWithEvidence } from "./http-json";

describe("shared HTTP agent", () => {
  let server: http.Server;
  let baseUrl: string;
  let connections: number;
  let openSockets: Set<Socket>;

  beforeEach(async () => {
    connections = 0;
    openSockets = new Set();
    server = http.createServer((req, res) => {
      if (req.url?.startsWith("/hang")) return;
      if (req.url?.startsWith("/limited")) res.statusCode = 429;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          req.url?.startsWith("/ledgers")
            ? { _embedded: { records: [{ sequence: 7, closed_at: "2026-01-01T00:00:00Z" }] } }
            : { "usd-coin": { usd: 1, last_updated_at: 1_700_000_000 } },
        ),
      );
    });
    server.on("connection", (socket) => {
      connections += 1;
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    destroyHttpJsonAgents();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("reuses one connection across calls from different adapters", async () => {
    const ctx = { timeoutMs: 1_000 };
    await new CoinGeckoAdapter(baseUrl).fetch({ metric: "usdc.usd.price" }, ctx);
    await new HorizonAdapter(baseUrl).fetch({ metric: "stellar.ledger.latest" }, ctx);
    await new CoinGeckoAdapter(baseUrl).fetch({ metric: "usdc.usd.price" }, ctx);

    expect(connections).toBe(1);
  });

  it("closes pooled sockets when destroyed", async () => {
    await getJsonWithEvidence(baseUrl, undefined, 1_000);
    expect(openSockets.size).toBe(1);

    const [socket] = openSockets;
    const closed = new Promise((resolve) => socket.once("close", resolve));
    destroyHttpJsonAgents();
    await closed;
    expect(openSockets.size).toBe(0);
  });

  it("still classifies timeouts and upstream errors", async () => {
    const timeout = await getJsonWithEvidence(`${baseUrl}/hang`, undefined, 50).catch((err: unknown) => err);
    expect(timeout).toBeInstanceOf(HttpJsonError);
    expect(timeout).toMatchObject({ kind: "timeout", retryable: true });

    const limited = await getJsonWithEvidence(`${baseUrl}/limited`, undefined, 1_000).catch((err: unknown) => err);
    expect(limited).toMatchObject({ kind: "http", status: 429, retryable: true });
  });
});
