import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import { NextFunction, Request, Response } from "express";

export const CORRELATION_ID_HEADER = "x-correlation-id";

const correlationStorage = new AsyncLocalStorage<string>();

/** Returns the correlation ID for the current async context, if any. */
export function getCorrelationId(): string | undefined {
  return correlationStorage.getStore();
}

/** Returns the current correlation ID or generates a fresh one. */
export function getOrCreateCorrelationId(): string {
  return correlationStorage.getStore() ?? randomUUID();
}

export function correlationIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header(CORRELATION_ID_HEADER);
  const correlationId = incoming && incoming.trim().length > 0 ? incoming.trim() : randomUUID();
  res.setHeader(CORRELATION_ID_HEADER, correlationId);
  correlationStorage.run(correlationId, () => next());
}
