import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import { NextFunction, Request, Response } from "express";

/**
 * Request-scoped storage for the correlation id. Express's `req` object is not
 * reachable from code that runs outside the request handler (e.g. provider
 * adapters), so the id is also published here and read via `getCorrelationId`.
 */
const correlationStorage = new AsyncLocalStorage<string>();

/**
 * Runs `fn` with `correlationId` bound to the current async context. Any code
 * invoked (directly or asynchronously) within `fn` can read it back through
 * `getCorrelationId()`.
 */
export function runWithCorrelationId<T>(correlationId: string, fn: () => T): T {
  return correlationStorage.run(correlationId, fn);
}

/**
 * Returns the correlation id bound to the active async context, or `undefined`
 * when called outside of a request handled by `correlationIdMiddleware`.
 */
export function getCorrelationId(): string | undefined {
  return correlationStorage.getStore();
}

/**
 * Attaches a correlation id to every request: reuses an incoming
 * `x-correlation-id` header when present, otherwise generates one. Set on
 * the request (read by AllExceptionsFilter), echoed back on the response so an
 * operator can tie a client-visible error body to a server log line, and bound
 * to the async context so downstream code can read it via `getCorrelationId`.
 */
export function correlationIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.headers["x-correlation-id"];
  const correlationId = (typeof incoming === "string" && incoming.trim()) || randomUUID();
  (req as Request & { correlationId?: string }).correlationId = correlationId;
  res.setHeader("x-correlation-id", correlationId);
  runWithCorrelationId(correlationId, () => next());
}