import { CliUsageError } from "../common/cli-exit-codes";
import { parseArgs, requireConfirmation } from "../../scripts/operator-cli";

function refusal(argv: string[]): Error | undefined {
  const { command, positional, flags } = parseArgs(argv);
  try {
    requireConfirmation(command, positional[0], flags);
    return undefined;
  } catch (err) {
    return err as Error;
  }
}

describe("operator-cli confirmation", () => {
  it("names the action and the feed when a pause is not confirmed", () => {
    const err = refusal(["pause", "market_crash", "--reason", "CoinGecko spike"]);
    expect(err).toBeInstanceOf(CliUsageError);
    expect(err?.message).toBe(
      'Pause feed "market_crash" (pause_feed) is high-impact and was not applied. ' +
        "Re-run with --yes to confirm, or --dry-run to preview."
    );
  });

  it("names the action and the source when a quarantine is not confirmed", () => {
    const err = refusal(["quarantine", "CoinGecko", "--reason", "bad prices"]);
    expect(err).toBeInstanceOf(CliUsageError);
    expect(err?.message).toContain('Quarantine source "CoinGecko" (quarantine_source)');
  });

  it("lets confirmed, dry-run and low-impact commands through", () => {
    expect(refusal(["pause", "market_crash", "--yes"])).toBeUndefined();
    expect(refusal(["pause", "market_crash", "--dry-run"])).toBeUndefined();
    expect(refusal(["resume", "market_crash"])).toBeUndefined();
    expect(refusal(["unquarantine", "CoinGecko"])).toBeUndefined();
  });
});
