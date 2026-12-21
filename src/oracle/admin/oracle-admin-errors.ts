import { HttpException } from "@nestjs/common";

/**
 * Body of every rejected oracle operator request.
 *
 * `code` is stable and machine-readable. `message` is a complete sentence that
 * names the control-plane action and why it did not take effect, so it can be
 * shown or read aloud to the operator as-is. `error` repeats the bare reason
 * for clients written against the older `{ error }` shape (and is what the
 * audit trail records).
 */
export interface OracleAdminErrorBody {
  statusCode: number;
  code: string;
  message: string;
  /** Audit action name of the rejected control, e.g. `feeds.pause`. */
  action: string;
  error: string;
  issues?: unknown[];
  retryAfter?: number;
}

export function rejectionMessage(action: string, reason: string): string {
  return `Oracle control "${action}" was rejected: ${reason.replace(/\.$/, "")}.`;
}

/** Builds an HttpException whose body is an OracleAdminErrorBody. */
export function oracleAdminRejection(
  status: number,
  code: string,
  action: string,
  reason: string,
  extra: Pick<OracleAdminErrorBody, "issues" | "retryAfter"> = {}
): HttpException {
  const body: OracleAdminErrorBody = {
    statusCode: status,
    code,
    message: rejectionMessage(action, reason),
    action,
    error: reason,
    ...extra,
  };
  return new HttpException(body, status);
}

/**
 * Adds the action name and an operator-readable message to an HttpException
 * raised inside a handler (which does not know its own audit action). Errors
 * that already carry an action, and non-HTTP errors, are returned unchanged.
 */
export function withAction(error: unknown, action: string): unknown {
  if (!(error instanceof HttpException)) return error;
  const body = error.getResponse();
  if (typeof body !== "object" || body === null || "action" in body) return error;
  const { error: reason, code, ...rest } = body as Record<string, unknown>;
  const text = typeof reason === "string" ? reason : error.message;
  return new HttpException(
    {
      statusCode: error.getStatus(),
      ...rest,
      code: typeof code === "string" ? code : "ORACLE_CONTROL_REJECTED",
      message: rejectionMessage(action, text),
      action,
      error: text,
    },
    error.getStatus(),
    { cause: error }
  );
}
