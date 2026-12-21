import { USAGE, buildUsage } from "../../../scripts/operator-cli";

describe("operator CLI usage text", () => {
  const sections = USAGE.split("\n\n");

  it("is split into labelled sections separated by blank lines", () => {
    expect(sections.map((s) => s.split("\n")[0])).toEqual([
      "Usage:",
      "Read-only commands:",
      "Mutating commands:",
      "Options:",
      "Examples:",
    ]);
  });

  it("lists every command and option on its own line", () => {
    const lines = USAGE.split("\n").map((l) => l.trim());
    for (const term of [
      "feeds",
      "readings <feed> [--limit N]",
      "decisions [--limit N]",
      "audit [--limit N]",
      "pause <feed>",
      "resume <feed>",
      "quarantine <source>",
      "unquarantine <source>",
      "--reason <text>",
      "--operator <id>",
      "--dry-run",
      "--yes",
      "--limit <n>",
      "--json",
      "--help",
    ]) {
      expect(lines.filter((l) => l === term || l.startsWith(`${term} `))).toHaveLength(1);
    }
  });

  it("contains no ANSI escape sequences", () => {
    expect(USAGE).not.toContain("\u001b[");
  });

  it("aligns descriptions in a single column", () => {
    const text = buildUsage([
      {
        heading: "Things:",
        entries: [
          { term: "a", description: "first" },
          { term: "longer", description: "second" },
        ],
      },
    ]);
    expect(text).toBe("Things:\n  a       first\n  longer  second");
  });
});
