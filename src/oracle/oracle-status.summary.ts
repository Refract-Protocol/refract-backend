import type { OracleReading } from "./oracle-reading";

/** A degraded reading is the fail-safe fallback; an unusable one failed the freshness guard. */
const isFailing = (reading: OracleReading): boolean => reading.degraded === true || reading.usable === false;

const componentName = ({ coverageType, source }: OracleReading): string =>
  source ? `${coverageType} (source ${source})` : coverageType;

function joinNames(names: string[]): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** One sentence naming the overall oracle status and, when degraded, every failing component. */
export function summarizeOracleStatus(readings: OracleReading[]): string {
  if (readings.length === 0) return "Oracle status is unknown because no readings are available.";
  const failing = readings.filter(isFailing).map(componentName);
  if (failing.length === 0) return "Oracle status is healthy and all checks are reporting live readings.";
  return `Oracle status is degraded because ${joinNames(failing)} ${failing.length === 1 ? "is" : "are"} failing.`;
}
