import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { Request, Response } from "express";
import { DomainError, ErrorDetails } from "../errors";
import { winstonLogger } from "../logger";

/**
 * Global exception filter (issue #60).
 *
 * Produces exactly one error envelope for every HTTP failure:
 *
 *   { error: { code, message, details?, correlationId, timestamp, path } }
 *
 * Status mapping:
 *   - DomainError subclasses carry their own status/code.
 *   - Nest HttpExceptions keep their status; their body is normalized.
 *   - Anything else becomes a 500 with a generic message; the full stack is
 *     logged server-side against the correlation id and never sent to the
 *     client.
 */

/** Documented error-code catalog. */
export const ERROR_CODES = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  RATE_LIMITED: 429,
  UPSTREAM_ERROR: 502,
  DEPENDENCY_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
} as const;

interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: ErrorDetails;
    correlationId: string;
    timestamp: string;
    path: string;
  };
}

interface FieldError {
  field: string;
  messages: string[];
}

/**
 * Extract field-level validation detail from a class-validator / ValidationPipe
 * payload. Supports:
 *   - `{ message: string[] }` (Nest ValidationPipe default)
 *   - `{ message: string[], errors: [{ property, constraints }] }`
 *   - `{ constraints: { field: string | string[] } }`
 *   - `{ fields: [{ field, messages }] }`
 */
function extractValidationFields(body: Record<string, unknown>): FieldError[] {
  const fields: FieldError[] = [];
  const push = (field: string, raw: unknown) => {
    const messages = (Array.isArray(raw) ? raw : [raw])
      .filter((m): m is string => typeof m === "string" && m.length > 0);
    if (messages.length > 0) fields.push({ field, messages });
  };

  if (Array.isArray(body.fields)) {
    for (const entry of body.fields) {
      if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        const field = typeof e.field === "string" ? e.field : undefined;
        if (field) push(field, e.messages ?? e.message);
      }
    }
  }

  if (body.constraints && typeof body.constraints === "object") {
    for (const [field, value] of Object.entries(
      body.constraints as Record<string, unknown>
    )) {
      push(field, value);
    }
  }

  if (Array.isArray(body.errors)) {
    for (const entry of body.errors) {
      if (entry && typeof entry === "object") {
        const e = entry as Record<string, unknown>;
        const field = typeof e.property === "string" ? e.property : undefined;
        if (field && e.constraints && typeof e.constraints === "object") {
          const msgs = Object.values(e.constraints as Record<string, unknown>);
          push(field, msgs);
        }
      }
    }
  }

  return fields;
}

/**
 * Parse a class-validator style message string such as
 * "email must be an email" into a field name when possible.
 */
function fieldFromMessage(message: string): string | undefined {
  const match = /^([A-Za-z_$][\w$.[\]]*)\s+/.exec(message);
  return match ? match[1] : undefined;
}

/**
 * BigInt is not JSON-serializable; convert it (and nested values) to a safe
 * representation so `details` never throws during serialization.
 */
function toSerializable(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toSerializable);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = toSerializable(v);
    }
    return out;
  }
  return value;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name, {
    logger: winstonLogger,
  });

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const correlationId =
      (request.headers["x-correlation-id"] as string | undefined) ??
      (request as Request & { correlationId?: string }).correlationId ??
      "unknown";
    const path = request.url;

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = "INTERNAL_ERROR";
    let message = "Internal server error";
    let details: ErrorDetails | undefined;

    if (exception instanceof DomainError) {
      status = exception.status;
      code = exception.code;
      message = exception.message;
      details = exception.details;
      if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
        this.logger.error(
          `Domain error [${correlationId}] ${request.method} ${path}: ${message}`,
          exception.stack
        );
      }
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      let validationFields: FieldError[] = [];
      let validationMessages: string[] = [];
      if (typeof body === "string") {
        message = body;
      } else if (body && typeof body === "object") {
        const b = body as Record<string, unknown>;
        // Normalize Nest's ValidationPipe shape ({ message: string[] })
        // and the legacy { error: "..." } shape into one envelope.
        if (Array.isArray(b.message)) {
          message = "Validation failed";
          validationMessages = b.message.filter(
            (m): m is string => typeof m === "string"
          );
          validationFields = extractValidationFields(b);
          code = "VALIDATION_ERROR";
        } else if (typeof b.message === "string") {
          message = b.message;
        } else if (typeof b.error === "string") {
          message = b.error;
        }
        if (validationFields.length === 0) {
          validationFields = extractValidationFields(b);
        }
        if (b.details && typeof b.details === "object") {
          details = b.details as ErrorDetails;
        }
      }
      // Pipe/validation failures (BadRequestException, ValidationPipe, custom
      // pipes such as StellarAddressPipe) are client errors: keep the useful
      // message and never downgrade them to a 500.
      if (status === HttpStatus.BAD_REQUEST) {
        code = "VALIDATION_ERROR";
        if (!message || message === "Internal server error") {
          message = "Validation failed";
        }
        if (validationFields.length === 0 && validationMessages.length > 0) {
          const grouped = new Map<string, string[]>();
          for (const msg of validationMessages) {
            const field = fieldFromMessage(msg) ?? "unknown";
            const list = grouped.get(field) ?? [];
            list.push(msg);
            grouped.set(field, list);
          }
          validationFields = Array.from(grouped.entries()).map(
            ([field, messages]) => ({ field, messages })
          );
        }
        if (validationFields.length > 0) {
          details = {
            ...(details ?? {}),
            fields: validationFields,
            ...(validationMessages.length > 0
              ? { messages: validationMessages }
              : {}),
          } as ErrorDetails;
        } else if (validationMessages.length > 0) {
          details = {
            ...(details ?? {}),
            messages: validationMessages,
          } as ErrorDetails;
        }
      } else {
        code = codeForStatus(status, code);
      }
      // Client errors are expected; log them without a stack trace.
      this.logger.warn(
        `Client error [${correlationId}] ${request.method} ${path}: ${status} ${message}`
      );
    } else {
      // Unhandled: log the full stack server-side, return a generic message.
      const err = exception instanceof Error ? exception : new Error(String(exception));
      this.logger.error(
        `Unhandled exception [${correlationId}] ${request.method} ${path}: ${err.message}`,
        err.stack
      );
      // Never leak internal messages, stack traces or details to the client.
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      code = "INTERNAL_ERROR";
      message = "Internal server error";
      details = undefined;
    }

    const envelope: ErrorEnvelope = {
      error: {
        code,
        message,
        ...(details ? { details: toSerializable(details) as ErrorDetails } : {}),
        correlationId,
        timestamp: new Date().toISOString(),
        path,
      },
    };

    response.status(status).json(envelope);
  }
}

function codeForStatus(status: number, fallback: string): string {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return "VALIDATION_ERROR";
    case HttpStatus.UNAUTHORIZED:
      return "UNAUTHORIZED";
    case HttpStatus.FORBIDDEN:
      return "FORBIDDEN";
    case HttpStatus.NOT_FOUND:
      return "NOT_FOUND";
    case HttpStatus.TOO_MANY_REQUESTS:
      return "RATE_LIMITED";
    case HttpStatus.BAD_GATEWAY:
      return "UPSTREAM_ERROR";
    case HttpStatus.SERVICE_UNAVAILABLE:
      return "DEPENDENCY_UNAVAILABLE";
    default:
      return fallback;
  }
}
