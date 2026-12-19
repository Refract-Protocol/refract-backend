/**
 * Lints an oracle feed / quorum config with the backend's startup rules.
 *
 *   npx ts-node scripts/oracle-config-lint.ts --file config/oracle-feeds.json --network mainnet
 *   npx ts-node scripts/oracle-config-lint.ts --file config/oracle-feeds.json --strict
 *
 * Example config to copy from: docs/oracle-feeds.example.json
 *
 * In a built image, run the compiled entry point directly:
 *   node dist/oracle/config/oracle-config-lint.cli.js --help
 *
 * Exit codes (CI gate contract):
 *   0  clean config (no errors, and no warnings when --strict is passed)
 *   1  findings: errors always fail; warnings fail only with --strict
 *   2  usage error or unreadable/malformed config
 */
import { runOracleConfigLint } from "../src/oracle/config/oracle-config-lint.cli";

/**
 * Normalises a diagnostic line so it is always emitted as exactly one line:
 * strips control characters (including CR/LF) and collapses any embedded
 * newlines into single spaces. This keeps piped output and screen readers
 * from receiving a dense blob or stray control bytes.
 */
function toSingleLine(line: string): string {
  return String(line)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n|\r|\n/g, " ")
    .trimEnd();
}

process.exitCode = runOracleConfigLint(process.argv.slice(2), {
  out: (line) => {
    for (const part of String(line).split(/\r\n|\r|\n/)) {
      const clean = toSingleLine(part);
      if (clean.length > 0) {
        process.stdout.write(`${clean}\n`);
      }
    }
  },
  err: (line) => {
    for (const part of String(line).split(/\r\n|\r|\n/)) {
      const clean = toSingleLine(part);
      if (clean.length > 0) {
        process.stderr.write(`${clean}\n`);
      }
    }
  },
});