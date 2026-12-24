import { confirmationMessage } from "../../scripts/operator-cli";

describe("operator-cli confirmation message (issue #760)", () => {
  it.each([
    ["pause", "oracle-xlm-usd", "Pause feed oracle-xlm-usd? "],
    ["quarantine", "CoinGecko", "Quarantine source CoinGecko? "],
  ])("%s names the action and target first", (command, target, expected) => {
    const message = confirmationMessage(command, target);
    expect(message.startsWith(expected)).toBe(true);
    expect(message).toContain("--yes");
    expect(message).toContain("--dry-run");
  });

  it("is plain printable text, with no colour or cursor control", () => {
    expect(confirmationMessage("pause", "oracle-xlm-usd")).toMatch(/^[\x20-\x7e]+$/);
  });
});
