import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { OPS_AUTH_ERROR_CODES, constantTimeEquals, extractOpsBearerToken } from "../admin-auth";

export { constantTimeEquals };

/**
 * Bearer-token guard for ops-only endpoints that reads `OPS_API_TOKEN`
 * straight from the environment.
 *
 * It is deliberately self-contained (no dependency on the typed AppConfig)
 * so feature modules can protect their ops routes without pulling in the
 * whole configuration tree.
 *
 * Contract (shared with `OpsAuthGuard`, see `src/common/admin-auth.ts`):
 * - `OPS_API_TOKEN` unset: fails closed with 503 `OPS_AUTH_NOT_CONFIGURED`.
 * - Header missing or not exactly `Authorization: Bearer <token>`: 401
 *   `OPS_AUTH_REQUIRED`.
 * - Well-formed header with the wrong token: 401 `OPS_AUTH_INVALID`.
 */
@Injectable()
export class OpsTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const configured = process.env.OPS_API_TOKEN?.trim();
    if (!configured) {
      throw new ServiceUnavailableException({
        code: OPS_AUTH_ERROR_CODES.notConfigured,
        error: "Ops API token not configured (OPS_API_TOKEN)",
      });
    }

    const req = context
      .switchToHttp()
      .getRequest<{ headers?: Record<string, string | string[] | undefined> }>();
    const presented = extractOpsBearerToken(req.headers);
    if (presented === null) {
      throw new UnauthorizedException({
        code: OPS_AUTH_ERROR_CODES.required,
        error: "Missing or malformed ops bearer token; expected 'Authorization: Bearer <token>'",
      });
    }
    if (!constantTimeEquals(presented, configured)) {
      throw new UnauthorizedException({
        code: OPS_AUTH_ERROR_CODES.invalid,
        error: "Invalid ops bearer token",
      });
    }
    return true;
  }
}
