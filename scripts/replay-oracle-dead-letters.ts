/**
 * Operator tooling for the oracle dead-letter queue.
 *
 * Inspect, replay, and purge dead-lettered oracle readings once the
 * underlying fault is fixed. Requires DATABASE_URL and the migration
 * src/db/migrations/004_oracle_dead_letter_queue.sql applied.
 *
 *   npx ts-node scripts/replay-oracle-dead-letters.ts depth
 *   npx ts-node scripts/replay-oracle-dead-letters.ts replay [--limit <n>]
 *   npx ts-node scripts/replay-oracle-dead-letters.ts replay --id <deadLetterId>
 *   npx ts-node scripts/replay-oracle-dead-letters.ts purge [--days <n>]
 */
import { Pool } from "pg";
import { OracleDeadLetterRepository } from "../src/oracle/oracle-dead-letter.repository";

export interface ReplayFailure {
  messageId: string;
  reason: string;
}

export interface ReplayReport {
  succeeded: number;
  failures: ReplayFailure[];
}

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Replays each dead-letter row individually so that a single failing row does
 * not abort the run and its message ID + reason can be reported at the end.
 */
export async function replayRows(
  rows: Array<{ id: string; messageId: string }>,
  replay: (id: string) => Promise<string>,
): Promise<ReplayReport> {
  const failures: ReplayFailure[] = [];
  let succeeded = 0;

  for (const row of rows) {
    try {
      const outcome = await replay(row.id);
      if (outcome === "inserted" || outcome === "duplicate") {
        succeeded += 1;
      } else {
        failures.push({ messageId: row.messageId, reason: `unexpected outcome "${outcome}"` });
      }
    } catch (err) {
      failures.push({ messageId: row.messageId, reason: errorReason(err) });
    }
  }

  return { succeeded, failures };
}

export function printReplayReport(report: ReplayReport): void {
  console.log(`Replay summary: succeeded=${report.succeeded} failed=${report.failures.length}`);
  if (report.failures.length > 0) {
    console.error("Failed dead-letter messages:");
    for (const failure of report.failures) {
      console.error(`  - messageId=${failure.messageId} reason=${failure.reason}`);
    }
  }
}
=======

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }

  const pool = new Pool({ connectionString });
  const deadLetters = new OracleDeadLetterRepository(pool);

  try {
    const command = process.argv[2];
    switch (command) {
      case "depth":
        console.log(await deadLetters.depth());
        break;
      case "replay": {
        const id = flag("--id");
        if (id) {
          const failures: ReplayFailure[] = [];
          let succeeded = 0;
          try {
            const outcome = await deadLetters.replay(id);
            console.log(outcome);
            if (outcome === "inserted" || outcome === "duplicate") {
              succeeded = 1;
            } else {
              failures.push({ messageId: id, reason: `unexpected outcome "${outcome}"` });
            }
          } catch (err) {
            failures.push({ messageId: id, reason: errorReason(err) });
          }
          printReplayReport({ succeeded, failures });
          if (failures.length > 0) {
            process.exitCode = 1;
          }
        } else {
          const limit = parseInt(flag("--limit") ?? "100", 10);
          const pending = await deadLetters.listPending(limit);
          const report = await replayRows(pending, (deadLetterId) => deadLetters.replay(deadLetterId));
          printReplayReport(report);
          if (report.failures.length > 0) {
            process.exitCode = 1;
          }
        }
        break;
      }
=======
      case "purge":
        console.log(await deadLetters.purgeReplayed(parseInt(flag("--days") ?? "30", 10)));
        break;
      default:
        throw new Error(`Unknown command "${command}" (expected depth | replay | purge)`);
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
=======
