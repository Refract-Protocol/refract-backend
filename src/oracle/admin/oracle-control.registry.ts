import { OracleConfigFile, OracleFeedDefinition } from "../config/oracle-feed-config";
import { OracleConfigIssue, validateOracleConfig } from "../config/oracle-config.validator";
import { TRUST_MODES } from "../config/oracle-feed-config";
import { currentActor, recordAuditChange } from "./oracle-audit";

export class ControlNotFoundError extends Error {}
export class ControlConflictError extends Error {}
export class ControlValidationError extends Error {
  constructor(
    message: string,
    readonly issues: OracleConfigIssue[] = []
  ) {
    super(message);
  }
}

export interface ControlActionSpec {
  /** Body parameters the action cannot run without. Path parameters are not listed. */
  readonly requiredParams: readonly string[];
}

/**
 * Every operator action and the body parameters it requires. This is the only
 * place an action is declared: `OperatorRoute` accepts nothing else, so a new
 * route does not compile until its action and parameters are listed here.
 * ControlParamsInterceptor checks requests against it before the handler runs.
 */
export const CONTROL_ACTIONS = {
  "operator.whoami": { requiredParams: [] },
  "feeds.list": { requiredParams: [] },
  "feeds.get": { requiredParams: [] },
  "feeds.upsert": { requiredParams: ["coverageType", "sources"] },
  "feeds.delete": { requiredParams: [] },
  "quorum.update": { requiredParams: ["minSources"] },
  "feeds.pause": { requiredParams: ["reason"] },
  "feeds.resume": { requiredParams: [] },
  "quarantine.override": { requiredParams: ["action", "reason"] },
  "quarantine.clear": { requiredParams: [] },
  "manual_override.set": { requiredParams: ["value", "reason", "expiresAt"] },
  "manual_override.clear": { requiredParams: [] },
  "bootstrap.list": { requiredParams: [] },
  "bootstrap.run": { requiredParams: [] },
  "audit.list": { requiredParams: [] },
} as const satisfies Record<string, ControlActionSpec>;

export type ControlAction = keyof typeof CONTROL_ACTIONS;

/** Required parameters of `action` that `body` lacks. `null` counts as missing. */
export function missingControlParams(action: ControlAction, body: unknown): string[] {
  const given = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const { requiredParams }: ControlActionSpec = CONTROL_ACTIONS[action];
  return requiredParams.filter((name) => given[name] === undefined || given[name] === null);
}

export interface Stamp {
  by: string;
  at: string;
}

export interface PauseState extends Stamp {
  paused: boolean;
  reason: string | null;
}

export interface QuarantineOverride extends Stamp {
  /** `quarantine` forces a source out; `release` forces a quarantined source back in. */
  action: "quarantine" | "release";
  reason: string;
  expiresAt: string | null;
}

export interface ManualOverride extends Stamp {
  value: number;
  reason: string;
  expiresAt: string;
}

export interface FeedView {
  definition: OracleFeedDefinition;
  revision: number;
  updatedBy: string;
  updatedAt: string;
  pause: PauseState | null;
  quarantineOverrides: Record<string, QuarantineOverride>;
  manualOverride: ManualOverride | null;
}

export interface MutationResult<T> {
  value: T;
  /** Validator warnings for the new state; errors block the change instead. */
  warnings: OracleConfigIssue[];
}

/** Manual value overrides must expire within this window, so a forgotten one cannot pin a feed forever. */
export const MAX_MANUAL_OVERRIDE_MS = 24 * 60 * 60 * 1000;

interface FeedRecord {
  definition: OracleFeedDefinition;
  revision: number;
  updatedBy: string;
  updatedAt: string;
}

export interface RegistryOptions {
  network: string;
  now?: () => number;
  /** Called with sources that a create or update added, so they can be bootstrapped. */
  onSourcesAdded?: (feedId: string, sources: OracleFeedDefinition["sources"]) => void;
}

/**
 * Describes a control-plane action: the parameters it requires and the
 * handler that performs it. The registry is the single source of truth for
 * both, so an action cannot be added without declaring its parameters.
 */
export interface ControlAction {
  /** Parameter names that must be present (and non-empty) in the request body. */
  requiredParams: readonly string[];
  handler: (body: Record<string, unknown>) => unknown;
}

const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

/**
 * Operator-controlled oracle state: feed definitions and quorum policy, plus
 * the runtime controls layered on top (pause, quarantine overrides, manual
 * value overrides).
 *
 * Every definition change is validated with the startup rules
 * (validateOracleConfig) against the whole feed set, so the API cannot
 * create a config the process would refuse to boot with. Every change is
 * stamped with the acting operator from the audit context and recorded as a
 * before/after change on the request's audit event.
 *
 * Pollers and publishers read the controls through isPaused,
 * quarantineOverride, and activeManualOverride.
 */
export class OracleControlRegistry {
  private readonly defaults: OracleConfigFile["defaults"];
  private readonly feeds = new Map<string, FeedRecord>();
  private readonly pauses = new Map<string, PauseState>();
  private readonly quarantine = new Map<string, Map<string, QuarantineOverride>>();
  private readonly manual = new Map<string, ManualOverride>();
  private readonly now: () => number;

  constructor(
    config: OracleConfigFile,
    private readonly options: RegistryOptions
  ) {
    this.now = options.now ?? Date.now;
    this.defaults = clone(config.defaults);
    const at = this.timestamp();
    for (const feed of config.feeds) {
      this.feeds.set(feed.id, { definition: clone(feed), revision: 1, updatedBy: "config", updatedAt: at });
    }
  }

  // ── Reads ──────────────────────────────────────────────────────────────

  listFeeds(): FeedView[] {
    return [...this.feeds.keys()].sort().map((id) => this.view(id));
  }

  getFeed(feedId: string): FeedView {
    this.require(feedId);
    return this.view(feedId);
  }

  isPaused(feedId: string): boolean {
    return this.pauses.get(feedId)?.paused ?? false;
  }

  quarantineOverride(feedId: string, sourceId: string): QuarantineOverride | null {
    const override = this.quarantine.get(feedId)?.get(sourceId);
    if (!override) return null;
    if (override.expiresAt && Date.parse(override.expiresAt) <= this.now()) return null;
    return clone(override);
  }

  activeManualOverride(feedId: string): ManualOverride | null {
    const override = this.manual.get(feedId);
    if (!override || Date.parse(override.expiresAt) <= this.now()) return null;
    return clone(override);
  }

  // ── Feed definitions and quorum policy ────────────────────────────────

  upsertFeed(
    feedId: string,
    definition: OracleFeedDefinition,
    expectedRevision?: number
  ): MutationResult<FeedView> {
    if (definition.id !== feedId) {
      throw new ControlValidationError(`Body id "${definition.id}" does not match path id "${feedId}"`);
    }
    const existing = this.feeds.get(feedId);
    this.checkRevision(feedId, existing, expectedRevision);

    const warnings = this.validateWith(feedId, definition);
    const before = existing ? clone(existing.definition) : null;
    this.feeds.set(feedId, {
      definition: clone(definition),
      revision: (existing?.revision ?? 0) + 1,
      ...this.stamp(),
    });
    recordAuditChange({ entity: "feed", id: feedId, before, after: clone(definition) });

    // Drop overrides that point at sources the new definition removed.
    const sourceIds = new Set(definition.sources.map((s) => s.id));
    for (const sourceId of this.quarantine.get(feedId)?.keys() ?? []) {
      if (!sourceIds.has(sourceId)) this.quarantine.get(feedId)?.delete(sourceId);
    }

    const previousIds = new Set(before?.sources.map((s) => s.id) ?? []);
    const added = definition.sources.filter((s) => !previousIds.has(s.id) && s.enabled !== false);
    if (added.length > 0) this.options.onSourcesAdded?.(feedId, clone(added));

    return { value: this.view(feedId), warnings };
  }

  deleteFeed(feedId: string, expectedRevision?: number): MutationResult<null> {
    const existing = this.require(feedId);
    this.checkRevision(feedId, existing, expectedRevision);
    const warnings = this.validateWith(feedId, null);

    this.feeds.delete(feedId);
    this.pauses.delete(feedId);
    this.quarantine.delete(feedId);
    this.manual.delete(feedId);
    recordAuditChange({ entity: "feed", id: feedId, before: clone(existing.definition), after: null });
    return { value: null, warnings };
  }

  updateQuorum(
    feedId: string,
    change: { trustMode?: string; minSources: number; maxDeviationBps?: number },
    expectedRevision?: number
  ): MutationResult<FeedView> {
    const existing = this.require(feedId);
    if (change.trustMode !== undefined && !(TRUST_MODES as readonly string[]).includes(change.trustMode)) {
      throw new ControlValidationError(`trustMode must be one of ${TRUST_MODES.join(", ")}`);
    }
    const definition: OracleFeedDefinition = {
      ...clone(existing.definition),
      ...(change.trustMode !== undefined ? { trustMode: change.trustMode } : {}),
      quorum: {
        minSources: change.minSources,
        ...(change.maxDeviationBps !== undefined
          ? { maxDeviationBps: change.maxDeviationBps }
          : existing.definition.quorum?.maxDeviationBps !== undefined
            ? { maxDeviationBps: existing.definition.quorum.maxDeviationBps }
            : {}),
      },
    };
    this.checkRevision(feedId, existing, expectedRevision);
    const warnings = this.validateWith(feedId, definition);

    this.feeds.set(feedId, { definition, revision: existing.revision + 1, ...this.stamp() });
    recordAuditChange({
      entity: "quorum",
      id: feedId,
      before: { trustMode: existing.definition.trustMode, quorum: existing.definition.quorum },
      after: { trustMode: definition.trustMode, quorum: definition.quorum },
    });
    return { value: this.view(feedId), warnings };
  }

  // ── Runtime controls ───────────────────────────────────────────────────

  pause(feedId: string, reason: string): PauseState {
    this.require(feed

/* … truncated 6048 chars — edit only what you need near the top … */
