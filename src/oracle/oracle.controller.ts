import { Controller, Get } from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { OracleStatusResponse, oracleStatusResponseSchema } from "../common/oracle-status.schemas";
import { summarizeOracleStatus } from "./oracle-status.summary";
import { OracleService } from "./oracle.service";

/**
 * Exposes the same "real" oracle checks (CoinGecko, Horizon, DeFiLlama —
 * see OracleService.checkAll()) that OracleScheduler polls every 60s and
 * broadcasts over the WebSocket feed, but as a plain REST GET. Before this,
 * a client had to open a WebSocket connection and wait for the next
 * above-"low" broadcast to see any oracle data at all — there was no way
 * to just ask "what's the current reading right now."
 *
 * checkAll() is now backed by a 55-second Redis cache so repeated HTTP
 * calls within a scheduler cycle do not issue duplicate CoinGecko /
 * DeFiLlama requests.  The `cached` field in the response body tells
 * callers whether the data came from cache or a fresh upstream call.
 *
 * `summary` states the overall status in one sentence for screen reader and
 * other text-only clients. It is derived from the returned readings.
 */
@ApiTags("Oracle")
@Controller("api/v1/oracle")
export class OracleController {
  constructor(private readonly oracleService: OracleService) {}

  @Get("status")
  @ApiOperation({ summary: "Read current oracle values" })
  @ApiResponse({ status: 200, description: "Current oracle readings and a one-sentence status summary" })
  async getStatus(): Promise<OracleStatusResponse> {
    const readings = await this.oracleService.checkAll();
    return oracleStatusResponseSchema.parse({ summary: summarizeOracleStatus(readings), readings });
  }
}
