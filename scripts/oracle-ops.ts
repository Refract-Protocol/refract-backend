/**
 * Operator / auditor CLI for the consensus evidence ledger.
 *
 *   npm run oracle:ops -- reconstruct --feed StablecoinDepeg --at 2026-10-21T14:00:00Z
 *   npm run oracle:ops -- holds --status escalated
 *
 * All commands are read-only and work from the persisted ledger file
 * (EVIDENCE_LEDGER_PATH or --ledger-file), never from a running server.
 */
import { runOracleOpsCli } from "../src/oracle/consensus/cli";
import { EXIT_REMOTE_ERROR } from "../src/common/cli-exit-codes";

let result: ReturnType<typeof runOracleOpsCli>;
try {
  result = runOracleOpsCli(process.argv.slice(2));
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`oracle-ops: ${message}\n`);
  process.exit(EXIT_REMOTE_ERROR);
}
import {
  ORACLE_CONTROL_OPERATIONS,
  type OracleControlOperation,
} from "../src/oracle/admin/oracle-control.registry";

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.exitCode);

/**
 * Build the interactive confirmation prompt for a destructive oracle control
 * operation. The prompt names both the operation and the target feed or
 * provider id so screen-reader users know exactly what they are confirming.
 */
export function buildOracleOpsConfirmationPrompt(
  operation: OracleControlOperation,
  targetId: string,
): string {
  const operationName = ORACLE_CONTROL_OPERATIONS[operation];
  return `Confirm ${operationName} for ${targetId}? Type the confirmation keyword to continue: `;
}
