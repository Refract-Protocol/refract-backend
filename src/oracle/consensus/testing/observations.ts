import { SourceObservation } from "../consensus";

/** Evaluation time shared by the observation fixtures. */
export const FIXTURE_NOW = 1_800_000_000_000;

export function observation(
  sourceId: string,
  value: number,
  overrides: Partial<SourceObservation> = {},
): SourceObservation {
  return { sourceId, value, weight: 1, observedAt: FIXTURE_NOW - 1_000, ...overrides };
}

/** A source disabled through config: it still reports, but its weight is 0. */
export function zeroWeightObservation(
  sourceId: string,
  value: number,
  overrides: Partial<SourceObservation> = {},
): SourceObservation {
  return observation(sourceId, value, { ...overrides, weight: 0 });
}
