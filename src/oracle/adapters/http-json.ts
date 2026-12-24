import { createHash } from "crypto";
import { Agent as HttpAgent } from "http";
import { Agent as HttpsAgent } from "https";
import axios, { AxiosInstance } from "axios";
import { CORRELATION_ID_HEADER, getOrCreateCorrelationId } from "../../common/correlation-id.middleware";
import { ObservationEvidence } from "./source-adapter";
import http from 'node:http';
import https from 'node:https';

const sharedHttpAgent = new http.Agent({ keepAlive: true });
const sharedHttpsAgent = new https.Agent({ keepAlive: true });

export interface HttpJsonRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  agent?: http.Agent | https.Agent;
}

export interface HttpJsonResponse<T = unknown> {
  status: number;
  data: T;
  headers: Record<string, string | string[] | undefined>;
}

/** Failure kinds the source registry can distinguish for retry decisions. */
export type HttpJsonErrorKind = "http" | "timeout" | "network";

/**
 * Thrown when an upstream call fails. `kind` separates HTTP status failures
 * (non-2xx) from transport failures (timeout / network) so retry logic can
 * treat them differently.
 */
export class HttpJsonError extends Error {
  constructor(
    readonly kind: HttpJsonErrorKind,
    message: string,
    readonly status?: number,
    readonly bodyExcerpt?: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "HttpJsonError";
  }

  get retryable(): boolean {
    const status = this.status ?? 0;
    return (
      this.kind === "timeout" ||
      this.kind === "network" ||
      status === 429 ||
      status >= 500
    );
  }
}

function getAgent(url: URL, override?: http.Agent | https.Agent): http.Agent | https.Agent {
  if (override) {
    return override;
  }
  return url.protocol === 'https:' ? sharedHttpsAgent : sharedHttpAgent;
}

function requestOnce<T>(
  url: URL,
  options: HttpJsonRequestOptions,
): Promise<HttpJsonResponse<T>> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      url,
      {
        method: options.method ?? 'GET',
        headers: options.headers,
        agent: getAgent(url, options.agent),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let data: unknown = body;
          if (body.length > 0) {
            try {
              data = JSON.parse(body);
            } catch {
              data = body;
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            data: data as T,
            headers: res.headers,
          });
        });
      },
/**
 * Shared GET-JSON helper for adapters. Reads the body as text so the exact
 * bytes can be hashed for the evidence trail before parsing.
 */
export async function getJsonWithEvidence<T>(
  url: string,
  params: Record<string, string | number | boolean> | undefined,
  timeoutMs: number,
  http: AxiosInstance = sharedHttpClient,
): Promise<JsonResponse<T>> {
  const correlationId = getOrCreateCorrelationId();
  const res = await http
    .get<string>(url, {
      params,
      timeout: timeoutMs,
      responseType: "text",
      transformResponse: (body: unknown) => body,
      validateStatus: () => true,
      headers: { [CORRELATION_ID_HEADER]: correlationId },
    })
    .catch((err: unknown) => {
      throw classifyTransportError(err);
    });
  const body = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
  if (res.status < 200 || res.status >= 300) {
    throw new HttpJsonError(
      "http",
      `upstream responded ${res.status}: ${body.slice(0, EXCERPT_CHARS)}`,
      res.status,
      body.slice(0, EXCERPT_CHARS),
    );

    if (options.timeoutMs !== undefined) {
      req.setTimeout(options.timeoutMs, () => {
        req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`));
      });
    }

    req.on('error', reject);
    req.end();
  });
}

export async function fetchJson<T = unknown>(
  url: string,
  options: HttpJsonRequestOptions = {},
): Promise<HttpJsonResponse<T>> {
  const parsedUrl = new URL(url);
  const retries = options.retries ?? 0;
  const retryDelayMs = options.retryDelayMs ?? 0;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await requestOnce<T>(parsedUrl, options);
    } catch (error) {
      lastError = error;
      if (attempt < retries && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function getSharedHttpAgent(url: string): http.Agent | https.Agent {
  return getAgent(new URL(url));
}
