import { BadRequestException, Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

const uuidv4 = randomUUID;
import { AppConfig } from "../config/configuration";
import { MetricsService } from "../metrics/metrics.service";
import { ActivePolicyIndex } from "./active-policy-index";
import { BuyPolicyDto } from "./dto/buy-policy.dto";
import { OracleTrustService } from "../oracle/oracle-trust.service";

const FLIGHT_DELAY_COVERAGE_TYPE = 4;
const COVERAGE_TYPE_VARIANTS = [
  "StablecoinDepeg",
  "MarketCrash",
  "LiquidationShield",
  "SmartContractRisk",
  "FlightDelay",
] as const;
const TRIGGER_THRESHOLDS = [500, 3000, 500, 500, 120];
const RISK_MULTIPLIERS = [1.0, 1.5, 2.0, 3.0, 0.8];
export const BASE_RATE_BPS_PARAM_KEY = "base_rate_bps";
const DEFAULT_BASE_RATE_BPS = 300;

export interface CoverageTypeCatalogEntry {
  id: number;
  name: string;
  description: string;
  riskLevel: string;
  riskMultiplier: number;
  baseRatePct: number;
  maxCoverage: number;
  trigger: string;
  icon: string;
  available: boolean;
  requiredFeeds: string[];
  unavailableReason?: string;
}

export interface StoredPolicy {
  id: string;
  holder: string;
  coverageType: number;
  coverageTypeName: string;
  coverageAmount: string;
  premium: string;
  durationDays: number;
  expiresAt: number;
  isActive: boolean;
  createdAt: string;
  triggerParams?: Record<string, unknown>;
}

export interface ProtocolParametersReader {
  getNumber(key: string, fallback: number): number;
}

const COVERAGE_NAMES = [
  "Stablecoin Depeg",
  "Market Crash",
  "Liquidation Shield",
  "Smart Contract Risk",
  "Flight Delay",
];

const COVERAGE_TYPES: CoverageTypeCatalogEntry[] = [
  {
    id: 0,
    name: "Stablecoin Depeg",
    description: "Pays out if a major stablecoin depegs below $0.95",
    riskLevel: "medium",
    riskMultiplier: 1.0,
    baseRatePct: 3.0,
    maxCoverage: 100_000,
    trigger: "USDC price < $0.95 for 15+ minutes",
    icon: "🪙",
    available: true,
    requiredFeeds: [],
  },
  {
    id: 1,
    name: "Market Crash",
    description: "Covers catastrophic market downturns exceeding 30% in 24h",
    riskLevel: "high",
    riskMultiplier: 1.5,
    baseRatePct: 4.5,
    maxCoverage: 50_000,
    trigger: "Market index 24h return < -30%",
    icon: "📉",
    available: true,
    requiredFeeds: [],
  },
  {
    id: 2,
    name: "Liquidation Shield",
    description: "Pays out if your DeFi position gets liquidated",
    riskLevel: "high",
    riskMultiplier: 2.0,
    baseRatePct: 6.0,
    maxCoverage: 200_000,
    trigger: "Collateral ratio drops below maintenance threshold",
    icon: "🛡️",
    available: true,
    requiredFeeds: [],
  },
  {
    id: 3,
    name: "Smart Contract Risk",
    description: "Protection against smart contract exploits and hacks",
    riskLevel: "critical",
    riskMultiplier: 3.0,
    baseRatePct: 9.0,
    maxCoverage: 500_000,
    trigger: "Covered protocol TVL drops >50% in <1 hour",
    icon: "🔐",
    available: true,
    requiredFeeds: [],
  },
  {
    id: 4,
    name: "Flight Delay",
    description: "Automatic payout for flight delays over 2 hours",
    riskLevel: "low",
    riskMultiplier: 0.8,
    baseRatePct: 2.4,
    maxCoverage: 2_000,
    trigger: "Flight delayed > 120 minutes per AviationStack data",
    icon: "✈️",
    available: true,
    requiredFeeds: [],
  },
];

@Injectable()
export class PolicyService {
  // In-memory store — only confirmed on-chain policies are exposed to claim
  // scans and lookups.
  private readonly policies = new Map<string, StoredPolicy>();
  // Only policies still marked active, so scans never visit settled ones.
  private readonly activePolicies = new ActivePolicyIndex<StoredPolicy>();
  private readonly pendingBuys = new Map<string, StoredPolicy>();

  private readonly server: rpc.Server;
  private readonly networkPassphrase: string;
  private readonly poolContractId: string;

  constructor(
    private readonly configService: ConfigService<AppConfig, true>,
    private readonly metricsService: MetricsService,
    private readonly parameters?: ProtocolParametersReader,
    @Optional() private readonly oracleTrust?: OracleTrustService,
  ) {
    const stellar = this.configService.get("stellar", { infer: true });
    this.server = new rpc.Server(stellar.sorobanRpcUrl);
    this.networkPassphrase = stellar.networkPassphrase;
    this.poolContractId = stellar.poolContractId;
  }

  private baseRateBps(): number {
    return this.parameters?.getNumber(BASE_RATE_BPS_PARAM_KEY, DEFAULT_BASE_RATE_BPS) ?? DEFAULT_BASE_RATE_BPS;
  }

  private buildPolicyParamsScVal(
    coverageType: number,
    coverageAmount: bigint,
    durationDays: number,
    triggerThreshold: number
  ): xdr.ScVal {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("coverage_amount"),
        val: nativeToScVal(coverageAmount, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("coverage_type"),
        val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(COVERAGE_TYPE_VARIANTS[coverageType])]),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("duration_days"),
        val: nativeToScVal(durationDays, { type: "u32" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("trigger_threshold"),
        val: nativeToScVal(triggerThreshold, { type: "i128" }),
      }),
    ]);
  }

  private async buildUnsignedBuyInvoke(holder: string, paramsScVal: xdr.ScVal): Promise<string> {
    if (!this.poolContractId) {
      throw new BadRequestException({ error: "Pool contract not configured (missing REFRACT_POOL_CONTRACT_ID)" });
    }
    try {
      const sourceAccount = await this.metricsService.observeSorobanRpc("get_account", () =>
        this.server.getAccount(holder)
      );
      const contract = new Contract(this.poolContractId);
      const operation = contract.call("buy_policy", new Address(holder).toScVal(), paramsScVal);

      const builtTx = new TransactionBuilder(sourceAccount, {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(operation)
        .setTimeout(30)
        .build();

      const preparedTx = await this.metricsService.observeSorobanRpc("prepare_transaction", () =>
        this.server.prepareTransaction(builtTx)
      );
      return preparedTx.toXDR();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new BadRequestException({ error: `Failed to build Soroban transaction: ${message}` });
    }
  }

  /**
   * Reads RefractPool.pool_config()'s min_coverage/max_coverage via
   * simulation — no signature or submission, this never changes state.
   * Returns null if the pool contract isn't configured or hasn't been
   * initialized on-chain yet (pool_config() itself returns None then).
   *
   * The pool enforces ONE global min/max coverage across every coverage
   * type (see _check_coverage_capacity in pool/src/lib.rs) — there's no
   * per-type bound on-chain, unlike COVERAGE_TYPES' maxCoverage below,
   * which is this catalog's own (stricter, per-type) product policy. Both
   * checks apply: the catalog caps what buy() will offer per type, this
   * catches the case where that per-type cap is still above whatever the
   * pool is actually configured to allow right now — e.g. after an admin
   * calls set_pool_config() — which the catalog alone can't see.
   *
   * pool_config() is a stateless view with no caller-specific args, so
   * when no holder is supplied the source account only needs to be
   * well-formed for the tx envelope — it never touches the network,
   * unlike getAccount().
   */
  async onChainCoverageBounds(holder?: string): Promise<{ minCoverage: bigint; maxCoverage: bigint } | null> {
    if (!this.poolContractId) return null;

    try {
      const sourceAccount = holder
        ? await this.server.getAccount(holder)
        : new Account(Keypair.random().publicKey(), "0");
      const operation = new Contract(this.poolContractId).call("pool_config");
      const tx = new TransactionBuilder(sourceAccount, {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(operation)
        .setTimeout(30)
        .build();
      const sim = await this.metricsService.observeSorobanRpc("simulate_transaction", () =>
        this.server.simulateTransaction(tx)
      );
      if (rpc.Api.isSimulationError(sim)) {
        throw new Error(sim.error);
      }
      const config = scValToNative(sim.result!.retval) as {
        min_coverage: bigint;
        max_coverage: bigint;
      } | null;
      if (!config) return null;
      return { minCoverage: config.min_coverage, maxCoverage: config.max_coverage };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new BadRequestException({ error: `Failed to read pool config: ${message}` });
    }
  }

  listTypes(): CoverageTypeCatalogEntry[] {
    return COVERAGE_TYPES.map((entry) => {
      const availability = this.oracleTrust?.getCoverageAvailability(COVERAGE_TYPE_VARIANTS[entry.id]);
      return {
        ...entry,
        available: availability?.available ?? true,
        requiredFeeds: availability?.requiredFeeds ?? [],
        unavailableReason: availability?.reason,
      };
    });
  }

  findByHolder(address: string): StoredPolicy[] {
    return [...this.policies.values()].filter((p) => p.holder === address);
  }

  findById(id: string): StoredPolicy | undefined {
    return this.policies.get(id);
  }

  listActive(): StoredPolicy[] {
    const now = Math.floor(Date.now() / 1000);
    return this.activePolicies.expiringAfter(now);
  }

  getExpiredActive(): StoredPolicy[] {
    const now = Math.floor(Date.now() / 1000);
    return this.activePolicies.expiredBy(now);
  }

  /** Marks a policy inactive after a claim has been paid out. */
  deactivate(id: string): void {
    const policy = this.policies.get(id);
    if (policy) {
      policy.isActive = false;
      this.policies.set(id, policy);
      this.activePolicies.remove(policy);
    }
  }

  /**
   * Activates a policy only after TxService has observed a successful
   * buy_policy transaction. Transaction hashes link the confirmation to the
   * metadata used to build that exact unsigned buy invocation.
   */
  activateFromBuyConfirmation(
    txHash: string,
    returnValue?: xdr.ScVal
  ): { onChainPolicyId: string } | null {
    const pending = this.pendingBuys.get(txHash);
    if (!pending) return null;

    this.pendingBuys.delete(txHash);
    if (!returnValue || returnValue.switch().name !== "scvU64") return null;

    let policyId: string;
    try {
      const decoded = scValToNative(returnValue);
      if (typeof decoded === "bigint") {
        policyId = decoded.toString();
      } else if (typeof decoded === "number" && Number.isSafeInteger(decoded) && decoded >= 0) {
        policyId = decoded.toString();
      } else if (typeof decoded === "string" && /^\d+$/.test(decoded)) {
        policyId = decoded;
      } else {
        return null;
      }
    } catch {
      return null;
    }

    if (BigInt(policyId) > 18_446_744_073_709_551_615n || this.policies.has(policyId)) {
      return null;
    }

    const policy = { ...pending, id: policyId, isActive: true };
    this.policies.set(policyId, policy);
    this.activePolicies.add(policy);
    return { onChainPolicyId: policyId };
  }

  async buy(dto: BuyPolicyDto): Promise<{ policy: StoredPolicy; txXdr: string; message: string }> {
    return this.buildBuy(dto, true);
  }

  async simulateBuy(dto: BuyPolicyDto): Promise<{ valid: true; policy: StoredPolicy; txXdr: string; message: string }> {
    const result = await this.buildBuy(dto, false);
    return { valid: true, ...result };
  }

  private async buildBuy(
    dto: BuyPolicyDto,
    storePolicy: boolean
  ): Promise<{ policy: StoredPolicy; txXdr: string; message: string }> {
    const { holder, coverageType, coverageAmount, durationDays, triggerParams } = dto;

    const catalogEntry = COVERAGE_TYPES[coverageType];
    if (!catalogEntry) {
      throw new BadRequestException({
        error: `coverageType must be between 0 and ${COVERAGE_TYPES.length - 1}`,
      });
    }
    const coverageAvailability = this.oracleTrust?.getCoverageAvailability(
      COVERAGE_TYPE_VARIANTS[coverageType],
    );
    if (coverageAvailability && !coverageAvailability.available) {
      throw new BadRequestException({
        error: `${catalogEntry.name} coverage is unavailable`,
        requiredFeeds: coverageAvailability.requiredFeeds,
        unavailableFeeds: coverageAvailability.unavailableFeeds,
        reason: coverageAvailability.reason,
      });
    }

    if (coverageType === FLIGHT_DELAY_COVERAGE_TYPE && typeof triggerParams?.flightNumber !== "string") {
      throw new BadRequestException({
        error: "Flight Delay coverage requires triggerParams.flightNumber",
      });
    }

    const coverage = BigInt(coverageAmount);
    if (coverage <= 0n) {
      throw new BadRequestException({ error: "coverageAmount must be greater than zero" });
    }

    const maxCoverage = catalogEntry.maxCoverage;
    if (coverage > BigInt(maxCoverage) * 10_000_000n) {
      throw new BadRequestException({
        error: `coverageAmount exceeds the ${COVERAGE_NAMES[coverageType]} maximum of ${maxCoverage} USDC`,
        maxCoverage,
      });
    }

    // The catalog check above is this service's own per-type policy, but
    // the pool enforces a single global bound across every type (see
    // onChainCoverageBounds' doc comment) — one that could be far tighter
    // (or, after a set_pool_config() change, looser) than what the catalog
    // advertises. Catch a mismatch here with a specific error instead of
    // letting buildUnsignedBuyInvoke's simulation fail it opaquely.
    const bounds = await this.onChainCoverageBounds(holder);
    if (bounds && (coverage < bounds.minCoverage || coverage > bounds.maxCoverage)) {
      throw new BadRequestException({
        error: `coverageAmount must be between ${bounds.minCoverage} and ${bounds.maxCoverage} (pool contract units) per the pool's current configuration`,
        minCoverage: bounds.minCoverage.toString(),
        maxCoverage: bounds.maxCoverage.toString(),
      });
    }

    const multiplier = RISK_MULTIPLIERS[coverageType];
    const annualRate = (this.baseRateBps() / 10_000) * multiplier; // bps -> fraction, e.g. 300bps * 1.0 = 0.03 (3%)
    const dailyRate = annualRate / 365;
    const premiumFraction = dailyRate * durationDays;
    const premium = BigInt(Math.floor(Number(coverage) * premiumFraction));

    const policyId = randomUUID();
    const expiresAt = Math.floor(Date.now() / 1000) + durationDays * 86400;

    const policy: StoredPolicy = {
      id: policyId,
      holder,
      coverageType,
      coverageTypeName: COVERAGE_NAMES[coverageType],
      coverageAmount,
      premium: premium.toString(),
      durationDays,
      expiresAt,
      isActive: false,
      createdAt: new Date().toISOString(),
      triggerParams,
    };

    const paramsScVal = this.buildPolicyParamsScVal(
      coverageType,
      coverage,
      durationDays,
      TRIGGER_THRESHOLDS[coverageType]
    );
    const txXdr = await this.buildUnsignedBuyInvoke(holder, paramsScVal);
    if (storePolicy) {
      const tx = TransactionBuilder.fromXDR(txXdr, this.networkPassphrase);
      this.pendingBuys.set(tx.hash().toString("hex"), policy);
    }

    return { policy, txXdr, message: "Sign and submit to activate coverage" };
  }
}
