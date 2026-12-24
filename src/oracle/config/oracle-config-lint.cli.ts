import { readFileSync } from "node:fs";
import { LoadedOracleConfig, OracleConfigFile, OracleConfigParseError, loadOracleConfig } from "./oracle-feed-config";
import { OracleConfigReport, formatReport, validateOracleConfig } from "./oracle-config.validator";

const USAGE = `Usage: oracle-config-lint [--file <path>] [--network <testnet|futurenet|mainnet>] [--strict] [--json]

Checks an oracle feed and quorum config with the same rules the backend
applies at startup. Without --file, it reads ORACLE_FEEDS_FILE or
ORACLE_FEEDS_JSON, or falls back to the built-in feeds.

  --file <path>     Config file to check
  --network <name>  Network to check against (default: STELLAR_NETWORK or testnet)
  --strict          Treat warnings as errors
  --json            Print the report as JSON

See docs/oracle-feeds.example.json for the canonical reference config shape.

Example:
  npx ts-node scripts/oracle-config-lint.ts --file docs/oracle-feeds.example.json

Exit codes: 0 valid, 1 invalid, 2 usage error or unreadable/malformed config.`;

export interface LintIo {
  out(line: string): void;
  err(line: string): void;
}

/**
 * Human-readable formatting of a validation report, shared between the lint
 * CLI and startup validation. Includes the config origin, each offending feed
 * name and the failing field/code for every error and warning.
 */
export function formatValidationReport(report: OracleConfigReport, origin?: string): string {
  return formatReport(report, origin);
}

/** Feed ids that appear more than once in the raw config, in first-seen order. */
function duplicateFeedIds(config: OracleConfigFile): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const feed of config.feeds) {
    if (!feed.id) continue;
    if (seen.has(feed.id) && !duplicates.includes(feed.id)) duplicates.push(feed.id);
    seen.add(feed.id);
  }
  return duplicates;
}

export function runOracleConfigLint(
  argv: string[],
  io: LintIo,
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8")
): number {
  let file: string | undefined;
  let network = env.STELLAR_NETWORK ?? "testnet";
  let strict = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      io.out(USAGE);
      return 0;
    } else if (arg === "--file" && argv[i + 1]) {
      file = argv[++i];
    } else if (arg === "--network" && argv[i + 1]) {
      network = argv[++i];
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      io.err(`Unknown or incomplete argument "${arg}"`);
      io.err(USAGE);
      return 2;
    }
  }

  let loaded: LoadedOracleConfig;
  try {
    const source: NodeJS.ProcessEnv = file
      ? { ...env, ORACLE_FEEDS_FILE: file, ORACLE_FEEDS_JSON: undefined }
      : env;
    loaded = loadOracleConfig(source, readFile);
  } catch (error) {
    if (error instanceof OracleConfigParseError) {
      // Unknown-key errors from the loader name the config path and each
      // unrecognised key; surface them the same way startup does.
      if (json) {
        io.out(JSON.stringify({ valid: false, origin: error.origin, parseErrors: error.issues }, null, 2));
      } else {
        io.err(error.message);
      }
    } else {
      io.err(error instanceof Error ? error.message : String(error));
    }
    return 2;
  }

  const report = validateOracleConfig(loaded.config, { network, env });
  const valid = report.errors.length === 0 && (!strict || report.warnings.length === 0);

  if (json) {
    io.out(JSON.stringify({ valid, origin: loaded.origin, network, strict, ...report }, null, 2));
  } else {
    (valid ? io.out : io.err)(formatValidationReport(report, loaded.origin));
    io.out(valid ? "OK" : "FAILED");
  }
  return valid ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runOracleConfigLint(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}
