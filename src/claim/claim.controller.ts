import { Body, Controller, Get, Param, Post, Query, UsePipes, ValidationPipe } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { plainToInstance } from "class-transformer";
import { PageKey, PageQueryDto, paginateDesc } from "../common/pagination";
import { ClaimResult } from "./claim-result";
import { ClaimService } from "./claim.service";
import {
  ClaimStatsOpsResponseDto,
  ClaimStatsResponseDto,
} from "./dto/claim-stats.response";
import { SubmitClaimDto } from "./dto/submit-claim.dto";

/**
 * A policy settles at most once (it is deactivated on payout), so
 * policyId is a unique tie-breaker for claims sharing a processedAt.
 */
const claimKey = (c: ClaimResult): PageKey => ({ at: c.processedAt, id: c.policyId });

/**
 * New in the NestJS migration — the pre-migration ClaimProcessor tracked
 * these stats internally but never exposed them over HTTP. Useful for
 * ops/observability, so it's kept as a small honest addition rather than
 * a pure like-for-like port.
 */
@ApiTags("claims")
@Controller("api/v1/claims")
@UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
export class ClaimController {
  constructor(private readonly claimService: ClaimService) {}

  @Get("stats")
  @ApiOperation({ summary: "Aggregate claim statistics" })
  @ApiOkResponse({ description: "Aggregate claim statistics", type: ClaimStatsResponseDto })
  async getStats(): Promise<ClaimStatsResponseDto> {
    return plainToInstance(ClaimStatsResponseDto, await this.claimService.getStats(), {
      excludeExtraneousValues: true,
    });
  }

  /**
   * Ops-only view of the stats. `settlementConfigured` is an operational
   * detail about the relayer and must not be served on the public stats
   * route above. Authentication for this route is handled separately.
   */
  @Get("stats/ops")
  @ApiOperation({ summary: "Ops-only claim statistics" })
  @ApiOkResponse({ description: "Ops-only claim statistics", type: ClaimStatsOpsResponseDto })
  async getOpsStats(): Promise<ClaimStatsOpsResponseDto> {
    return plainToInstance(
      ClaimStatsOpsResponseDto,
      await this.claimService.getStats(),
      { excludeExtraneousValues: true },
    );
  }

  /** Newest first, keyset-paginated on (processedAt, policyId); `?limit=` defaults to 50. */
  @Get("holder/:address")
  async getHistoryForHolder(@Param("address") address: string, @Query() query: PageQueryDto) {
    const page = paginateDesc(this.claimService.getHistoryForHolder(address), claimKey, query, 50);
    return { claims: page.items, nextCursor: page.nextCursor };
  }

  /** Newest first across all holders; `?limit=` defaults to 10, as before pagination. */
  @Get("recent")
  async getRecent(@Query() query: PageQueryDto) {
    const page = paginateDesc(this.claimService.getRecentSettlements(Infinity), claimKey, query, 10);
    return { claims: page.items, nextCursor: page.nextCursor };
  }

  /**
   * Claim submission. The class-level ValidationPipe validates `SubmitClaimDto`
   * (whitelist/forbidNonWhitelisted/transform), so non-positive, non-integer or
   * over-limit amounts are rejected with a 400 before reaching the service.
   */
  @Post("submit")
  @ApiOperation({ summary: "Submit a claim" })
  submitClaim(@Body() dto: SubmitClaimDto) {
    return this.claimService.submitClaim(dto);
  }
}
