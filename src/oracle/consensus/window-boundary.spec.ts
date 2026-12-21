import { computeConsensus } from "./consensus.engine";
import { QuorumPolicyEvent, ReadingEvent } from "./evidence.types";
import { readingsAt, SourceState } from "./ledger-view";
import { windowBoundaryCases } from "./testing/fixtures";

const AT = 1_760_000_000_000;
const MAX_AGE_MS = 5 * 60_000;
const FEED = "StablecoinDepeg";

const policy = {
  feedId: FEED,
  version: 1,
  minSources: 1,
  minTotalWeight: 1,
  maxReadingAgeMs: MAX_AGE_MS,
  trigger: { op: "lt", threshold: 0.95 },
} as QuorumPolicyEvent;

const source: SourceState = {
  sourceId: "kraken",
  providerId: "kraken",
  feedId: FEED,
  version: 1,
  status: "active",
  weight: 1,
  retentionDays: 30,
  effectiveFrom: 0,
};

const reading = (observedAt: number) =>
  ({
    kind: "reading",
    seq: 1,
    recordedAt: AT,
    readingId: "r1",
    feedId: FEED,
    sourceId: "kraken",
    value: 1,
    observedAt,
    payloadHash: null,
    signature: "verified",
  }) as ReadingEvent;

describe("consensus window boundaries (issue #740)", () => {
  it.each(windowBoundaryCases(AT, MAX_AGE_MS))("engine: reading $name -> counted: $counted", ({ observedAt, counted }) => {
    const readings = [reading(observedAt)];
    const result = computeConsensus({ feedId: FEED, at: AT, policy, sources: [source], readings });

    expect(result.outcome).toBe(counted ? "decision" : "no_decision");
    expect(result.contributing).toHaveLength(counted ? 1 : 0);
    expect(result.eligibility[0].reason).toBe(counted ? null : "no_reading_in_window");
  });

  it.each(windowBoundaryCases(AT, MAX_AGE_MS))("ledger view: reading $name -> returned: $counted", ({ observedAt, counted }) => {
    expect(readingsAt([reading(observedAt)], FEED, AT, AT - MAX_AGE_MS)).toHaveLength(counted ? 1 : 0);
  });
});
