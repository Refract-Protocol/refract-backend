import { timingSafeEqual } from "node:crypto";
import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";

/**
 * Stable error code returned when an ops request is missing credentials or
 * presents an invalid token. Documented in `docs/oracle-safety-controls.md`.
 */
export const OPS_AUTH_REQUIRED_CODE = "OPS_AUTH_REQUIRED";

/**
 * Bearer-token guard for ops-only endpoints that reads `OPS_API_TOKEN`
 * straight from the environment.
 *
 * Contract:
 * - Header: `Authorization: Bearer <token>`
 * - Token source: `OPS_API_TOKEN` environment variable
 * - Failure: 401 Unauthorized with `{ code: "OPS_AUTH_REQUIRED", error: "..." }`
 *
 * It is deliberately self-contained (no dependency on the typed AppConfig)
 * so feature modules can protect their ops routes without pulling in the
 * whole configuration tree. It fails closed: when `OPS_API_TOKEN` is unset
 * every request is rejected.
 */
@Injectable()
export class OpsTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const configured = process.env.OPS_API_TOKEN?.trim();
    if (!configured) {
      throw new UnauthorizedException({
        code: OPS_AUTH_REQUIRED_CODE,
        error: "Ops API token not configured (OPS_API_TOKEN)",
      });
    }

    const req = context.switchToHttp().getRequest<{ headers: { authorization?: string } }>();
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    if (!match || !constantTimeEquals(match[1].trim(), configured)) {
      throw new UnauthorizedException({
        code: OPS_AUTH_REQUIRED_CODE,
        error: "Invalid or missing ops bearer token",
      });
    }
    return true;
  }
}

export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}