import { timingSafeEqual } from "node:crypto";
import { Injectable, SetMetadata, UnauthorizedException, ServiceUnavailableException, type ExecutionContext } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import { AppConfig } from "../config/configuration";

const ADMIN_ONLY_METADATA = "admin-only";
const COMMUNITY_READ_METADATA = "community-read";

export type ApiKeyScope = "admin" | "community";

export interface CommunityApiKeyRecord {
  key: string;
  scope: "community";
  contact: string;
  rateLimitPerMinute: number;
  createdAt: string;
}

/**
 * Ops bearer-token header contract, shared by `OpsTokenGuard` and
 * `OpsAuthGuard`. Callers must send exactly `Authorization: Bearer <token>`:
 * the scheme is case-sensitive, separated by a single space, and the token may
 * not contain whitespace. Anything else is treated as a missing token.
 */
export const OPS_AUTH_HEADER = "authorization";
export const OPS_AUTH_SCHEME = "Bearer";

/** Machine-readable codes returned in the body of ops auth rejections. */
export const OPS_AUTH_ERROR_CODES = {
  /** OPS_API_TOKEN is unset: the guard fails closed with 503. */
  notConfigured: "OPS_AUTH_NOT_CONFIGURED",
  /** Header missing or not in the documented `Bearer <token>` form: 401. */
  required: "OPS_AUTH_REQUIRED",
  /** Well-formed header carrying a token that does not match: 401. */
  invalid: "OPS_AUTH_INVALID",
} as const;

const OPS_BEARER_PATTERN = new RegExp(`^${OPS_AUTH_SCHEME} ([^\\s]+)$`);

/**
 * Returns the bearer token from the ops auth header, or null when the header
 * is absent, repeated, or not in the exact documented form.
 */
export function extractOpsBearerToken(
  headers: Record<string, string | string[] | undefined> | undefined,
): string | null {
  const value = headers?.[OPS_AUTH_HEADER];
  if (typeof value !== "string") return null;
  const match = OPS_BEARER_PATTERN.exec(value);
  return match ? match[1] : null;
}

export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function AdminOnly(): MethodDecorator & ClassDecorator {
  return SetMetadata(ADMIN_ONLY_METADATA, true);
}

/**
 * Marks a read-only endpoint as accessible to community-scoped API keys.
 * Community keys are never accepted on endpoints lacking this metadata, so
 * write/admin routes remain unreachable for community callers by construction.
 */
export function CommunityReadable(): MethodDecorator & ClassDecorator {
  return SetMetadata(COMMUNITY_READ_METADATA, true);
}

@Injectable()
export class AdminApiKeyGuard {
  constructor(
    private readonly reflector: Reflector,
    private readonly configService: ConfigService<AppConfig, true>
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const isAdminOnly = this.reflector.getAllAndOverride<boolean>(ADMIN_ONLY_METADATA, [
      context.getHandler(),
      context.getClass(),
    ]);
    const isCommunityReadable = this.reflector.getAllAndOverride<boolean>(COMMUNITY_READ_METADATA, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!isAdminOnly && !isCommunityReadable) return true;

    const request = context.switchToHttp().getRequest<{
      get(name: string): string | undefined;
      apiKeyScope?: ApiKeyScope;
    }>();
    const providedKey = request.get("x-api-key");

    // Admin-only endpoints require the admin key and never accept community keys.
    if (isAdminOnly) {
      const configuredKey = this.configService.get("adminApiKey", { infer: true });
      if (!configuredKey) {
        throw new ServiceUnavailableException({
          code: "ADMIN_AUTH_NOT_CONFIGURED",
          error: "Admin authentication is not configured.",
        });
      }
      if (!providedKey || !this.keysMatch(providedKey, configuredKey)) {
        throw new UnauthorizedException({
          code: "ADMIN_AUTH_REQUIRED",
          error: "A valid admin API key is required.",
        });
      }
      request.apiKeyScope = "admin";
      return true;
    }

    // Community-readable endpoints accept the admin key or a valid community key.
    const configuredKey = this.configService.get("adminApiKey", { infer: true });
    if (configuredKey && providedKey && this.keysMatch(providedKey, configuredKey)) {
      request.apiKeyScope = "admin";
      return true;
    }

    const communityKey = providedKey ? this.findCommunityKey(providedKey) : undefined;
    if (!communityKey) {
      throw new UnauthorizedException({
        code: "COMMUNITY_AUTH_REQUIRED",
        error: "A valid community API key is required.",
      });
    }
    request.apiKeyScope = "community";
    return true;
  }

  private findCommunityKey(providedKey: string): CommunityApiKeyRecord | undefined {
    const keys = this.configService.get("communityApiKeys", { infer: true }) ?? [];
    return keys.find((record) => this.keysMatch(providedKey, record.key));
  }

  private keysMatch(providedKey: string, configuredKey: string): boolean {
    const provided = Buffer.from(providedKey);
    const configured = Buffer.from(configuredKey);
    return provided.length === configured.length && timingSafeEqual(provided, configured);
  }
}
