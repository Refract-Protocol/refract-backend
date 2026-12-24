/**
 * Operator CLI: inspect oracle feeds and apply audited manual overrides.
 *
 *   npx ts-node scripts/operator-cli.ts <command> [args] [flags]
 *
 * Read-only commands query Postgres directly and work while the service is down.
 * Mutating commands go through OperatorControls (single transaction + audit row).
 */
import { Pool } from "pg";
import { MutationAction, OperatorControls } from "../src/oracle/operator-controls";
import { CliUsageError, EXIT_REMOTE_ERROR, EXIT_USAGE_ERROR } from "../src/common/cli-exit-codes";

interface CommandHelp {
  usage: string;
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

const USAGE = formatUsage();

const MUTATIONS: Record<string, { action: MutationAction; destructive: boolean }> = {
  pause: { action: "pause_feed", destructive: true },
  resume: { action: "resume_feed", destructive: false },
  quarantine: { action: "quarantine_source", destructive: true },
  unquarantine: { action: "unquarantine_source", destructive: false },
};

export interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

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
      const { action, destructive } = MUTATIONS[command];
      const target = positional[0];
      if (!target) throw new CliUsageError(`${command} requires a target`);
      const dryRun = flags["dry-run"] === true;
      if (destructive && !dryRun && flags.yes !== true) {
        throw new CliUsageError(`${command} is high-impact: re-run with --yes to confirm, or --dry-run to preview`);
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
