import { Type } from "class-transformer";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { HoldDisposition, SignatureStatus, SourceStatus } from "../evidence.types";

export class RegisterSourceDto {
  @IsString() @IsNotEmpty() @MaxLength(80) sourceId!: string;
  @IsString() @IsNotEmpty() @MaxLength(80) providerId!: string;
  @IsString() @IsNotEmpty() @MaxLength(80) feedId!: string;
  @IsOptional() @IsIn(["active", "warmup", "quarantined"]) status?: Exclude<SourceStatus, "retired">;
  @IsNumber() @Min(0) weight!: number;
  @IsOptional() @IsInt() @Min(0) warmupMs?: number;
  @IsInt() @Min(0) retentionDays!: number;
  @IsOptional() @IsString() @MaxLength(200) credentialRef?: string;
  @IsOptional() @IsString() @MaxLength(200) declaredUpstream?: string;
}

class TriggerRuleDto {
  @IsIn(["lt", "gt"]) op!: "lt" | "gt";
  @IsNumber() threshold!: number;
}

export class SetConsensusWindowDto {
  @IsString() @IsNotEmpty() @MaxLength(80) feedId!: string;
  // A zero or negative window never accumulates enough readings to close,
  // stalling the feed silently (#579) — reject it at the boundary instead.
  @IsInt() @Min(1) windowDurationMs!: number;
}

export class SetQuorumPolicyDto {
  @IsString() @IsNotEmpty() @MaxLength(80) feedId!: string;
  @IsInt() @Min(1) minSources!: number;
  @IsOptional() @IsInt() @Min(1) expectedSources?: number;
  @IsNumber() @Min(0) minTotalWeight!: number;
  /**
   * Maximum age (ms) of a reading for it to count toward quorum.
   * Defaults to 300000 (5 minutes) when omitted.
   */
  @IsOptional() @IsInt() @Min(1) maxReadingAgeMs?: number;
  @ValidateNested() @Type(() => TriggerRuleDto) trigger!: TriggerRuleDto;
}

export class RecordReadingDto {
  @IsString() @IsNotEmpty() @MaxLength(80) feedId!: string;
  @IsString() @IsNotEmpty() @MaxLength(80) sourceId!: string;
  @IsNumber() value!: number;
  @IsInt() observedAt!: number;
  @IsOptional() @IsInt() @Min(0) ledgerSeq?: number;
  @IsOptional() @IsString() @MaxLength(1_000_000) rawPayload?: string;
  @IsOptional() @IsIn(["verified", "pending", "failed", "not_required"]) signature?: SignatureStatus;
}

/**
 * Collapse duplicate readings within a single tick so each (feedId, sourceId)
 * pair contributes at most once toward quorum (#777). When a provider returns
 * the same source more than once in one tick, the first reading is kept and
 * subsequent duplicates are dropped; quorum is then computed over distinct
 * sources only.
 */
export function dedupeReadingsBySource<T extends { feedId: string; sourceId: string }>(
  readings: readonly T[],
): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const reading of readings) {
    const key = `${reading.feedId}\u0000${reading.sourceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(reading);
  }
  return deduped;
}

export class SignatureResultDto {
  @IsIn(["verified", "failed"]) result!: "verified" | "failed";
}

export class HoldDispositionDto {
  @IsIn(["approve_payout", "deny", "extend_hold"]) disposition!: HoldDisposition;
  @IsString() @IsNotEmpty() @MaxLength(120) actor!: string;
  @IsString() @IsNotEmpty() @MaxLength(2000) note!: string;
  @IsOptional() @IsInt() @Min(1) extendMs?: number;
}

export class OffboardSourceDto {
  @IsString() @IsNotEmpty() @MaxLength(120) actor!: string;
  @IsString() @IsNotEmpty() @MaxLength(2000) reason!: string;
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @IsOptional() @IsBoolean() acknowledgeQuorumLoss?: boolean;
}
