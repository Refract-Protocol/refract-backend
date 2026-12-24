import { Controller, Get, HttpCode, HttpStatus, Query, Req, Res } from "@nestjs/common";
import { Request, Response } from "express";
import { Public } from "../auth/public.decorator";
import { HealthService } from "./health.service";

@Controller("health")
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  /**
   * @deprecated Use GET /health/live or GET /health/ready instead.
   * Retained for backward compatibility.
   */
  @Public()
  @Get()
  getHealth(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return respond(req, res, {
      status: "ok",
      protocol: "Refract",
      deprecated: true,
      message: "Use /health/live or /health/ready",
    });
  }

  /**
   * Process-level liveness only. Never touches a dependency, so a transient
   * dependency outage can never cause an orchestrator to kill a healthy pod.
   */
  @Public()
  @Get("live")
  @HttpCode(HttpStatus.OK)
  getLiveness() {
    return this.healthService.getLiveness();
  }

  /**
   * Aggregated readiness across database, Redis, Soroban RPC and Stellar
   * configuration. Returns 503 when any required dependency is not ready or
   * an operator has paused the oracle (status "degraded", reason in body).
   */
  @Public()
  @Get("ready")
  async getReadiness(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query("refresh") refresh?: string,
  ) {
    const forceRefresh = refresh === "true" || refresh === "1";
    const result = await this.healthService.getReadiness({ forceRefresh });
    res.status(result.ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return respond(req, res, {
      ...result,
      checks: result.checks ?? {},
    });
  }

  /**
   * Detailed per-dependency report. Authenticated (no @Public decorator) and
   * never exposes the relayer secret — only the derived public key.
   */
  @Get("detail")
  async getDetail() {
    return this.healthService.getDetail();
  }
}

/** JSON by default; `Accept: text/plain` gets one `name: value` line per check. */
function respond(req: Request, res: Response, body: object) {
  if (req.accepts(["application/json", "text/plain"]) !== "text/plain") return body;
  res.type("text/plain");
  return toPlainText(body);
}

function toPlainText(value: object, prefix = ""): string {
  return Object.entries(value)
    .map(([key, v]) => {
      const name = `${prefix}${key}`;
      if (v !== null && typeof v === "object" && !Array.isArray(v)) return toPlainText(v, `${name}.`);
      return `${name}: ${v !== null && typeof v === "object" ? JSON.stringify(v) : String(v)}`;
    })
    .join("\n");
}
