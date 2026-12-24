import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { OpsAuthGuard } from "../../common/guards/ops-auth.guard";
import { DisputeService, TransitionDisputeInput, UUID } from "./dispute.service";

type OpsRequest = Request & { apiKey?: { name?: string } };

// details.field surfaces in the global error envelope; a top-level `field` would be dropped by AllExceptionsFilter.
const requireDisputeId = (value: string): string => {
  if (!UUID.test(value)) {
    throw new BadRequestException({ message: "Dispute id must be a UUID.", details: { field: "id" } });
  }
  return value;
};

const requireString = (value: unknown, field: string, max: number): string => {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw new BadRequestException(`${field} is required (max ${max} characters)`);
  }
  return value.trim();
}

/**
 * `claim_disputes.id` is a UUID column, so a malformed id never reaches a row —
 * it fails in the driver, and the client gets an error that does not say what
 * was wrong with what it sent. This turns it into the same shape of 400 the
 * rest of the controller returns, naming the field and the expected form.
 */
const disputeId = () =>
  new ParseUUIDPipe({
    version: "4",
    exceptionFactory: () =>
      new BadRequestException(
        "id must be a dispute UUID, e.g. 3f2504e0-4f89-41d3-9a0c-0305e82c3301",
      ),
  });

const optionalString = (value: unknown, field: string, max: number): string | undefined =>
  value === undefined || value === null ? undefined : requireString(value, field, max);

const RESOLUTIONS = ["under_review", "upheld", "reversed", "withdrawn"] as const;

/**
 * Bonded challenge API for payout decisions. Every route is ops-authenticated:
 * a bond must be posted by a known operator before a dispute is recorded, so
 * anonymous callers cannot open disputes against bonds they never posted.
 * Operator-scoped auth and on-chain bond verification are follow-ups.
 */
@ApiTags("disputes")
@Controller("api/v1/disputes")
@UseGuards(OpsAuthGuard)
export class DisputeController {
  constructor(private readonly disputes: DisputeService) {}

  @ApiOperation({ summary: "Open a bonded challenge against a payout decision inside its window" })
  @Post()
  open(@Req() req: OpsRequest, @Body() body: { decisionId?: unknown; reason?: unknown; bondReference?: unknown }) {
    return this.disputes.open({
      decisionId: requireString(body?.decisionId, "decisionId", 256),
      reason: requireString(body?.reason, "reason", 2000),
      bondReference: requireString(body?.bondReference, "bondReference", 256),
      actor: req.apiKey?.name ?? "ops",
    });
  }

  @ApiOperation({ summary: "Get a dispute's status, bond state and reversal link" })
  @Get(":id")
  get(@Param("id", disputeId()) id: string) {
    return this.disputes.get(id);
  }

  @ApiOperation({
    summary: "Move a dispute to under_review, upheld, reversed or withdrawn",
    description:
      "Reversal requires replacementDecisionId: the recomputed decision that supersedes the disputed one. " +
      "The original settlement and evidence are not modified.",
  })
  @Post(":id/transitions")
  async transition(
    @Req() req: OpsRequest,
    @Param("id", disputeId()) id: string,
    @Body() body: { to?: unknown; note?: unknown; replacementDecisionId?: unknown },
  ) {
    requireDisputeId(id);
    const to = body?.to;
    if (typeof to !== "string" || !(RESOLUTIONS as readonly string[]).includes(to)) {
      throw new BadRequestException(`to must be one of ${RESOLUTIONS.join(", ")}`);
    }
    const input: TransitionDisputeInput = {
      to: to as TransitionDisputeInput["to"],
      note: optionalString(body.note, "note", 2000),
      replacementDecisionId: optionalString(body.replacementDecisionId, "replacementDecisionId", 256),
      actor: req.apiKey?.name ?? "ops",
    };
    try {
      return await this.disputes.transition(id, input);
    } catch (err) {
      // A dispute that is already final (upheld/reversed/withdrawn) cannot be resolved again.
      if (err instanceof ConflictException) throw new ConflictException(err.message);
      throw err;
    }
  }
}
