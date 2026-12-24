/**
 * Operator CLI: inspect oracle feeds and apply audited manual overrides.
 *
 *   npx ts-node scripts/operator-cli.ts <command> [args] [flags]
 *
 * Read-only commands query Postgres directly and work while the service is down.
 * Mutating commands go through OperatorControls (single transaction + audit row).
 */
import { Pool } from "pg";
import { MutationAction, OperatorControls, describeMutation } from "../src/oracle/operator-controls";
import { CliUsageError, EXIT_REMOTE_ERROR, EXIT_USAGE_ERROR } from "../src/common/cli-exit-codes";

interface CommandHelp {
  usage: string;
  description: string;
}

interface UsageEntry {
  /** Command, argument or flag as typed, e.g. `readings <feed> [--limit N]`. */
  term: string;
  /** One-line description. */
  description: string;
}

/** Subcommands in display order. The help text is generated from this table. */
const COMMAND_GROUPS: { title: string; commands: CommandHelp[] }[] = [
  {
    title: "Read-only:",
    commands: [
      { usage: "feeds", description: "List feeds with pause state and health" },
      { usage: "readings <feed> [--limit N]", description: "Recent readings grouped by source" },
      { usage: "decisions [--limit N]", description: "Recent claim decisions with evidence links" },
      { usage: "audit [--limit N]", description: "Recent operator actions" },
    ],
  },
  {
    title: "Mutating (require --reason; operator from --operator or OPERATOR_ID):",
    commands: [
      { usage: "pause <feed>", description: "Pause a feed (requires --yes)" },
      { usage: "resume <feed>", description: "Resume a feed" },
      { usage: "quarantine <source>", description: "Quarantine a source (requires --yes)" },
      { usage: "unquarantine <source>", description: "Release a source" },
    ],
  },
];

const FLAGS = ["--reason <text>", "--operator <id>", "--dry-run", "--yes", "--limit <n>", "--json", "--help"];

interface UsageSection {
  heading: string;
  /** Optional note printed under the heading, before the entries. */
  note?: string;
  entries: UsageEntry[];
}

/** Renders the help text: one `<usage>  <description>` line per subcommand, one line per flag. */
export function formatUsage(): string {
  const width = Math.max(...COMMAND_GROUPS.flatMap((g) => g.commands).map((c) => c.usage.length)) + 2;
  const row = (c: CommandHelp) => `  ${c.usage.padEnd(width)}${c.description}`;
  const sections = [
    ...COMMAND_GROUPS.map((g) => [g.title, ...g.commands.map(row)].join("\n")),
    ["Flags:", ...FLAGS.map((f) => `  ${f}`)].join("\n"),
  ];
  return ["Usage: operator-cli <command> [args] [flags]", ...sections].join("\n\n");
}

/**
 * Help text is laid out as labelled sections separated by blank lines, with
 * one entry per line, so screen readers announce each heading separately
 * instead of reading the whole usage as one run-on paragraph. Plain text
 * only: no ANSI colour codes.
 */
const USAGE_SECTIONS: UsageSection[] = [
  {
    heading: "Usage:",
    entries: [{ term: "operator-cli <command> [args] [flags]", description: "" }],
  },
  {
    heading: "Read-only commands:",
    entries: [
      { term: "feeds", description: "List feeds with pause state and health" },
      { term: "readings <feed> [--limit N]", description: "Recent readings grouped by source" },
      { term: "decisions [--limit N]", description: "Recent claim decisions with evidence links" },
      { term: "audit [--limit N]", description: "Recent operator actions" },
    ],
  },
  {
    heading: "Mutating commands:",
    note: "All require --reason. The operator is taken from --operator or OPERATOR_ID.",
    entries: [
      { term: "pause <feed>", description: "Pause a feed (requires --yes)" },
      { term: "resume <feed>", description: "Resume a feed" },
      { term: "quarantine <source>", description: "Quarantine a source (requires --yes)" },
      { term: "unquarantine <source>", description: "Release a source" },
    ],
  },
  {
    heading: "Options:",
    entries: [
      { term: "--reason <text>", description: "Reason recorded in the audit log" },
      { term: "--operator <id>", description: "Operator id (defaults to OPERATOR_ID)" },
      { term: "--dry-run", description: "Preview a mutation without applying it" },
      { term: "--yes", description: "Confirm a high-impact mutation" },
      { term: "--limit <n>", description: "Number of rows to show (1-500, default 20)" },
      { term: "--json", description: "Print machine-readable JSON" },
      { term: "--help", description: "Show this help" },
    ],
  },
  {
    heading: "Examples:",
    entries: [
      { term: "operator-cli feeds", description: "" },
      { term: "operator-cli readings <feed> --limit 50", description: "" },
      { term: "operator-cli pause <feed> --reason <text> --yes", description: "" },
    ],
  },
];

const USAGE = formatUsage();

/** Builds the plain-text help shown for --help and for usage errors. */
export function buildUsage(sections: UsageSection[] = USAGE_SECTIONS): string {
  const width = Math.max(...sections.flatMap((s) => s.entries.filter((e) => e.description).map((e) => e.term.length)));
  return sections
    .map((section) => {
      const lines = [section.heading];
      if (section.note) lines.push(`  ${section.note}`);
      for (const { term, description } of section.entries) {
        lines.push(description ? `  ${term.padEnd(width)}  ${description}` : `  ${term}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

export const USAGE = buildUsage();

const MUTATIONS: Record<string, { action: MutationAction; label: string; destructive: boolean }> = {
  pause: { action: "pause_feed", label: "Pause feed", destructive: true },
  resume: { action: "resume_feed", label: "Resume feed", destructive: false },
  quarantine: { action: "quarantine_source", label: "Quarantine source", destructive: true },
  unquarantine: { action: "unquarantine_source", label: "Release source", destructive: false },
};

/**
 * Text shown when a high-impact command is run without --yes. Leads with the
 * action and target in plain words (no colour or cursor control), so it reads
 * correctly when piped or spoken by a screen reader.
 */
export function confirmationMessage(command: string, target: string): string {
  return `${MUTATIONS[command].label} ${target}? Not applied: re-run with --yes to confirm, or --dry-run to preview`;
}

export interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

const READ_ONLY_COMMANDS = new Set(["feeds", "readings", "decisions", "audit"]);

const VALUE_FLAGS = new Set(["reason", "operator", "limit"]);
const BOOL_FLAGS = new Set(["dry-run", "yes", "help", "json"]);

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    const name = a.slice(2);
    if (BOOL_FLAGS.has(name)) {
      flags[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new CliUsageError(`--${name} requires a value`);
      flags[name] = v;
    } else {
      throw new CliUsageError(`unknown flag --${name}`);
    }
  }
  const [command = "", ...positional] = rest;
  return { command, positional, flags };
}

/**
 * Refuses a high-impact mutation that was not confirmed with --yes. The
 * message names the action and its target so the operator can see exactly
 * what they would be confirming before re-running.
 */
export function requireConfirmation(
  command: string,
  target: string,
  flags: ParsedArgs["flags"]
): void {
  const mutation = MUTATIONS[command];
  if (!mutation?.destructive || flags["dry-run"] === true || flags.yes === true) return;
  throw new CliUsageError(
    `${describeMutation(mutation.action, target)} is high-impact and was not applied. ` +
      `Re-run with --yes to confirm, or --dry-run to preview.`
  );
}

function limitOf(flags: ParsedArgs["flags"]): number {
  if (flags.limit === undefined) return 20;
  const n = Number(flags.limit);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new CliUsageError("--limit must be an integer between 1 and 500");
  return n;
}

async function main(): Promise<void> {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  if (!command || flags.help) {
    console.log(USAGE);
    return;
  }
  if (!READ_ONLY_COMMANDS.has(command) && !MUTATIONS[command]) {
    throw new CliUsageError(`unknown command "${command}"\n\n${USAGE}`);
  }
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new CliUsageError("DATABASE_URL is not set");
  const pool = new Pool({ connectionString: url });
  const ops = new OperatorControls(pool);

  const asJson = flags.json === true;

  try {
    if (command === "feeds") {
      const feeds = await ops.listFeeds();
      if (asJson) {
        console.log(JSON.stringify(feeds, null, 2));
      } else {
        console.table(
          feeds.map((f) => ({
            feed: f.coverageType,
            health: f.health,
            paused: f.paused,
            lastReading: f.lastReadingAt?.toISOString() ?? "-",
            lastSource: f.lastSource ?? "-",
            "readings/1h": f.readings1h,
            pauseReason: f.pauseReason ?? "",
          }))
        );
      }
    } else if (command === "readings") {
      if (!positional[0]) throw new Error("readings requires <feed>");
      const grouped = await ops.recentReadings(positional[0], limitOf(flags));
      if (asJson) {
        console.log(JSON.stringify(Object.fromEntries(grouped), null, 2));
      } else {
        for (const [source, rows] of grouped) {
          console.log(`\n${source}${rows[0].quarantined ? "  [QUARANTINED]" : ""}`);
          for (const r of rows) {
            console.log(`  ${new Date(r.recorded_at).toISOString()}  value=${r.value}  severity=${r.severity}`);
          }
        }
      }
    } else if (command === "decisions") {
      const decisions = await ops.recentDecisions(limitOf(flags));
      if (asJson) {
        console.log(JSON.stringify(decisions, null, 2));
      } else {
        console.table(
          decisions.map((d) => ({
            claim: d.id,
            feed: d.coverage_type,
            triggerValue: d.trigger_value,
            source: d.trigger_source,
            processedAt: new Date(d.processed_at).toISOString(),
            evidence: d.evidence ?? "-",
          }))
        );
      }
    } else if (command === "audit") {
      const audit = await ops.recentAudit(limitOf(flags));
      if (asJson) {
        console.log(JSON.stringify(audit, null, 2));
      } else {
        console.table(audit);
      }
    } else if (MUTATIONS[command]) {
      const { action } = MUTATIONS[command];
      const target = positional[0];
      if (!target) throw new CliUsageError(`${command} requires a target`);
      const dryRun = flags["dry-run"] === true;
requireConfirmation(command, target, flags);
      if (destructive && !dryRun && flags.yes !== true) {
        throw new CliUsageError(confirmationMessage(command, target));
      }
      const res = await ops.mutate({
        action,
        target,
        operator: String(flags.operator ?? process.env.OPERATOR_ID ?? ""),
        reason: String(flags.reason ?? ""),
        dryRun,
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`${res.dryRun ? "[dry-run] would apply" : "applied"} ${res.action} on ${res.target}`);
        console.log(`  changed: ${res.changed}`);
        console.log(`  before:  ${JSON.stringify(res.before)}`);
        console.log(`  after:   ${JSON.stringify(res.after)}`);
      }
    } else {
      throw new CliUsageError(`unknown command "${command}"\n\n${USAGE}`);
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    if (err instanceof CliUsageError) {
      console.error(`usage error: ${err.message}`);
      process.exit(EXIT_USAGE_ERROR);
      return;
    }
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(EXIT_REMOTE_ERROR);
  });
}
