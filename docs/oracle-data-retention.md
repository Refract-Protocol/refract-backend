# Oracle data retention, archival, and restore

Old raw oracle readings are archived to files, not deleted. A partition leaves the live database only after a verified archive of it exists.

## Retention matrix

| Data class | Storage | Retention window | Dropped by retention job? | Notes |
| --- | --- | --- | --- | --- |
| Raw oracle readings (`oracle_events`) | Monthly range partitions (`oracle_events_YYYY_MM`) | `DB_ORACLE_RETENTION_MONTHS` (default 6) | Yes, only after a verified archive exists and no open dispute pin | Archived to `oracle_events_YYYY_MM.jsonl.gz` before drop |
| Corroboration inputs and probe results | Not persisted in this repo yet | n/a | n/a | When added, partition by time with the same pattern and add to this matrix |
| Decisions (trigger / claim outcomes) | Not persisted in this repo yet | n/a | n/a | Must be stored with either an inlined input snapshot or stable reading ids, see below |
| Evidence ledger | Not present in this repo yet | n/a | n/a | Append-only. The retention job must never update or delete it |
| Idempotency keys (`idempotency_keys`) | Plain table | 24 hours | Yes (`purgeStaleIdempotencyKeys`) | Clients are not expected to retry a write after 24 hours |

## Retention window

- **Setting:** `DB_ORACLE_RETENTION_MONTHS`, default `6`. It is read directly from `process.env` in two places that must agree: `OracleRetentionService` (`src/oracle/oracle-retention.service.ts`) and `scripts/archive-oracle-partitions.ts`. It is not in `src/config/env.schema.ts`, so it is not validated.
- **Meaning:** a partition is eligible when its month is strictly older than the current UTC month minus the window.
- **Failure mode:** a non-numeric value makes the cutoff `NaN`. The archive script then archives nothing and exits 0, and the drop job drops nothing. Nothing is lost, but retention silently stops. Check the value after any deploy.
- `--cutoff YYYY-MM` on the archive script overrides the window for that run only. The drop job has no override.

## Partition archive lifecycle

The archive lifecycle was added by `src/db/migrations/004_oracle_partition_archive_lifecycle.sql`. That migration creates two tables:

- `oracle_partition_archives`: the archive manifest, one row per archived partition.
- `oracle_partition_pins`: dispute pins that keep a partition from being dropped.

`scripts/archive-oracle-partitions.ts` fills in the manifest, and `OracleRetentionService` (`src/oracle/oracle-retention.service.ts`) reads both tables before it drops anything.

### Lifecycle states

Each monthly `oracle_events_YYYY_MM` partition moves through these states in order. A partition never skips the archive step.

| State | How to tell | What moves it on |
| --- | --- | --- |
| **Live (open)** | Partition exists. It is the current or a future month. | The month ends. |
| **Live (closed)** | Partition exists for a past month that is still inside the retention window. It gets no new rows. | The month falls past the cutoff (`DB_ORACLE_RETENTION_MONTHS` or `--cutoff`). |
| **Eligible, unarchived** | Partition exists and is older than the cutoff, but has no `verified` manifest row. The drop job logs it as "no verified archive" and keeps it. | An archive script run. |
| **Archived (`verified`)** | Partition exists and `oracle_partition_archives.status = 'verified'`, with `sha256`, `row_count`, `archive_path` and `verified_at` set. The data is in the database *and* in the artifact. | The next drop cron, unless the partition is pinned. |
| **Pinned** | Archived, but there is a row in `oracle_partition_pins` with `released_at IS NULL`. The drop job keeps it. | An operator sets `released_at` (see [Dispute pins](#dispute-pins)). |
| **Dropped** | The partition table is gone. The manifest row and the artifact file remain, and the artifact is now the only copy. | Nothing. Restore follows the [restore runbook](#restore-runbook). |

The manifest `status` column allows two values: `written` and `verified`. The current script never stores `written`. It writes the artifact, re-reads it, compares the checksum and row count with the source partition, and only then inserts the row directly as `verified`. A `written` row, for example from a manual insert, does **not** make a partition eligible to drop. The drop job checks for `status = 'verified'` only.

### Archived partitions vs deleted rows

Retention here never deletes individual rows from `oracle_events`. It removes whole monthly partitions, and only after archiving them.

| | Archived and dropped partition | Deleted rows (not done by this repo) |
| --- | --- | --- |
| Where the data lives | `oracle_events_YYYY_MM.jsonl.gz` under the `--out` directory, recorded in `oracle_partition_archives` | Nowhere |
| Recoverable | Yes, into a scratch database via the restore runbook | No |
| Proof of what was removed | `sha256` and `row_count` in the manifest, checkable with `--verify` | None |
| Columns kept | The six exported columns only (see [Archive artifact format](#archive-artifact-format)) | n/a |
| Queryable from the app | No. A dropped partition's rows no longer appear in `oracle_events` queries. | No |

When you count retention as "data we still hold", dropped partitions are still held, just offline. They leave the live database, not the organisation. Delete an artifact only under your archive retention policy (see [Where archives go](#where-archives-go-and-how-long-they-are-kept)), and check that no open dispute references its month first.

### Archive script reference

`scripts/archive-oracle-partitions.ts` accepts exactly these flags. It has no `--help`; any other argument, including `--help`, exits with `Unknown argument: <flag>`.

| Flag | Required | Meaning |
| --- | --- | --- |
| `--out <dir>` | Yes, unless `--verify` is given | Directory for artifacts. It is created if missing. There is no default. |
| `--cutoff YYYY-MM` | No | Archive partitions strictly older than this month. It must be before the current UTC month. The default is the current UTC month minus `DB_ORACLE_RETENTION_MONTHS`. |
| `--dry-run` | No | Prints `[dry-run] <partition>: would archive` or `skip (already verified)` for each eligible partition. It writes no files and no manifest rows. It still needs `DATABASE_URL`. |
| `--verify <file>` | No | Checks one artifact's SHA-256 and row count against its manifest row, then prints `verified <file>`. With this flag the other flags are ignored. |

| Environment variable | Required | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | Yes, for every mode | Postgres connection string. The script reads partitions and the manifest from it. |
| `DB_ORACLE_RETENTION_MONTHS` | No (default `6`) | Retention window in months, used when `--cutoff` is not given. It must match the value the app uses (see [Retention window](#retention-window)). |

On success, each archived partition prints `archived <partition>: <rows> rows, sha256=<hex>`, and each already-verified partition prints `skip <partition>: already verified`. On any error the script prints the message to stderr and exits `1`. Errors include a missing `--out`, a missing `DATABASE_URL`, a malformed `--cutoff`, and a row-count or checksum mismatch. On a mismatch the script deletes the artifact and writes no manifest row. Usage examples are in [Running the archive job](#running-the-archive-job).

### Jobs

1. **Partition maintenance** (`OracleRetentionService.ensureUpcomingPartitions`, `@Cron("0 1 * * *")`, also run at app bootstrap) creates the current and next two monthly partitions.
2. **Archive** (`scripts/archive-oracle-partitions.ts`, run by an operator or scheduler; nothing in this repo schedules it) exports every closed partition older than the cutoff to `<out>/oracle_events_YYYY_MM.jsonl.gz`. It re-reads the file, checks it, and then writes a `verified` row to `oracle_partition_archives`. The row holds the absolute path, SHA-256, and row count.
3. **Drop** (`OracleRetentionService.pruneOldPartitions`, `@Cron("0 2 * * *")`) runs `DROP TABLE` on a partition only if all three hold:
   - it is older than the retention window,
   - it has a `verified` row in `oracle_partition_archives`, and
   - it has no open pin in `oracle_partition_pins` (`released_at IS NULL`).

   Any other partition is logged and kept. Nothing is dropped without an archive. The drop job never deletes an archive file or a manifest row.

**Schedule time zone:** the `@Cron` decorators set no `timeZone`, so the jobs run at the server's local time, not UTC. They are UTC only if the host clock is UTC. The drop job's month cutoff also uses local time, while the archive script uses UTC. A mismatch can only delay drops, because the drop job still requires a verified archive.

## Where archives go and how long they are kept

- **Location:** the directory passed to `--out`. There is no default and no storage config in this repo. The manifest records the absolute path, but `--verify` checks whatever file you pass it and does not compare the path.
- **Not deleted by this repo:** no job here deletes an archive file or an `oracle_partition_archives` row.
- **Duration:** not defined here. There is no expiry in code, so how long archives are kept is an operator policy. Once a partition is dropped, its archive is the only copy of those readings. Keep archives for at least as long as the disputes they support, and back them up.

### Dispute pins

A dispute that references readings in a partition must pin that partition:

```sql
INSERT INTO oracle_partition_pins (partition_name, reason)
VALUES ('oracle_events_2026_01', 'dispute #<id>');
```

Release the pin after the dispute window has elapsed:

```sql
UPDATE oracle_partition_pins SET released_at = NOW()
 WHERE partition_name = 'oracle_events_2026_01' AND released_at IS NULL;
```

### Decision input preservation (for future decision tables)

When a decision is stored, it must be reproducible after raw readings expire. Choose one of:

- **Inline snapshot:** store the exact input readings in the decision row (`JSONB`).
- **Stable reading ids:** store the `(id, recorded_at)` of each input reading. The partition holding them must stay pinned until the decision's dispute window closes.

## Archive artifact format

- File: `<out>/oracle_events_YYYY_MM.jsonl.gz`
- One JSON object per line, with keys `id, coverage_type, value, source, severity, recorded_at`, ordered by `(recorded_at, id)`.
- **Only those six columns are exported.** Columns added by later migrations are not in the artifact: `seq`, `kind`, `payload`, `ingested_at`, `observed_at`, `payload_digest`, `usable`, `rejection_reason`, and `replayed_from_dead_letter_id`. The artifact is a reading export, not a full row dump.
- Timestamps are rendered in UTC. The gzip header has no timestamp, so the same partition exports to the same bytes.
- Integrity: SHA-256 of the artifact file, row count, and a parse check on every line, which only confirms each line is JSON with `id` and `recorded_at`. Both values are stored in `oracle_partition_archives`.
- Signing is not implemented. If required, sign the `sha256` column with an operator key and store the signature alongside the manifest.

## Running the archive job

`DATABASE_URL` is required for every mode, including `--verify`, because the script reads the manifest from that database.

Dry run (no files written, no manifest rows):

```sh
DATABASE_URL=postgresql://... npx ts-node scripts/archive-oracle-partitions.ts --out ./archives --dry-run
```

Archive partitions older than the retention window:

```sh
DATABASE_URL=postgresql://... npx ts-node scripts/archive-oracle-partitions.ts --out /var/archives/oracle
```

Archive partitions older than a specific month:

```sh
DATABASE_URL=postgresql://... npx ts-node scripts/archive-oracle-partitions.ts --out ./archives --cutoff 2026-04
```

The job is idempotent: verified partitions are skipped, so re-running after a crash resumes where it stopped. The job never archives the current UTC month.

Verify an artifact against its manifest row:

```sh
DATABASE_URL=postgresql://... npx ts-node scripts/archive-oracle-partitions.ts --verify ./archives/oracle_events_2026_01.jsonl.gz
```

## Restore runbook

Restores go to a scratch database. Production `oracle_events` is not changed by this procedure.

1. Confirm the artifact against its manifest row. This checks the checksum and row count. Run it against the database that holds the manifest, which is production or a copy of it:

   ```sh
   DATABASE_URL=postgresql://... npx ts-node scripts/archive-oracle-partitions.ts --verify /var/archives/oracle/oracle_events_2026_01.jsonl.gz
   ```

2. Create a scratch database with an `oracle_events` table that has at least the six exported columns. The partitioned schema is not in this checkout: `src/db/schema.sql` and `src/db/migrations/001_idempotency_and_oracle_partitioning.sql` are empty files. The table itself comes from the node-pg-migrate baseline (`migrations/1748476800000_baseline-schema.ts`), which defines a plain, unpartitioned `oracle_events` with those six columns. I have not run this path, so confirm it creates a usable table before relying on it:

   ```sh
   createdb refract_restore
   DATABASE_URL=postgresql://.../refract_restore npm run migrate:up
   ```

3. Load the rows. Stage the JSONL as text, then insert the six columns. The other columns take their defaults, and the archive does not carry them (see the format section):

   ```sh
   zcat /var/archives/oracle/oracle_events_2026_01.jsonl.gz > /tmp/oracle_events_2026_01.jsonl
   psql refract_restore <<'SQL'
   CREATE TEMP TABLE staged (line TEXT);
   \copy staged (line) FROM '/tmp/oracle_events_2026_01.jsonl'
   INSERT INTO oracle_events (id, coverage_type, value, source, severity, recorded_at)
   SELECT j.id, j.coverage_type::coverage_type, j.value, j.source, j.severity, j.recorded_at
     FROM staged s,
          LATERAL jsonb_to_record(s.line::jsonb)
            AS j(id BIGINT, coverage_type TEXT, value NUMERIC, source TEXT, severity TEXT, recorded_at TIMESTAMPTZ);
   SQL
   ```

   **Fidelity limit:** the restored rows lack the evidence fields listed above, so `seq` and `payload` are lost and the evidence chain cannot be rebuilt from this restore. Rejected readings also come back `usable = true`, because `usable` is not in the artifact and takes its default. Treat the restore as a restore of readings only, and do not use it to answer questions that depend on rejection status.

4. Compare the restored row count with the manifest, on the scratch database:

   ```sql
   SELECT COUNT(*) FROM oracle_events WHERE recorded_at >= '2026-01-01' AND recorded_at < '2026-02-01';
   ```

   The result must equal `row_count` in `oracle_partition_archives`.

5. Once the restore is confirmed, drop the scratch database.

## Migration notes

- `src/db/migrations/004_oracle_partition_archive_lifecycle.sql` creates two new tables and takes no lock on `oracle_events`. It assumes the partitioned `oracle_events` from `001_idempotency_and_oracle_partitioning.sql`, which is empty in this checkout.
- Deploying the retention change without running the archive job first means partitions older than the window are kept and logged as "no verified archive". This is intended. Run the archive job, then the drop cron will proceed.
