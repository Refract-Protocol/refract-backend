import { CLI_EXIT_CODES } from "../../common/cli-exit-codes";
import { LoadedOracleConfig, loadOracleConfig } from "./oracle-feed-config";
import {
  OracleConfigReport,
  formatReport,
  primeOracleConfigCache,
  validateOracleConfig,
} from "./oracle-config.validator";

export class OracleConfigInvalidError extends Error {
  constructor(
    message: string,
    readonly report?: OracleConfigReport
  ) {
    super(message);
  }
}

export interface StartupLogger {
  log(message: string): void;
  warn(message: string): void;
}

export interface ValidatedOracleConfig extends LoadedOracleConfig {
  report: OracleConfigReport;
}

const truthy = (value: string | undefined): boolean =>
  ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());

/**
 * Loads and validates the oracle feed config. Call it before the Nest app is
 * created, so a bad config stops the process before any poller, publisher,
 * or claim settler starts.
 *
 * Throws {@link OracleConfigInvalidError} on any error (unless
 * `SANDBOX_MODE=true`, which warns and continues), or on any warning when
 * `ORACLE_CONFIG_STRICT=true`.
 */
export function assertOracleConfigAtStartup(
  env: NodeJS.ProcessEnv = process.env,
  logger?: StartupLogger
): ValidatedOracleConfig {
  let loaded: LoadedOracleConfig;
  try {
    loaded = primeOracleConfigCache(loadOracleConfig(env));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Parse/load failures (including unknown-key rejections) always stop
    // startup, even in sandbox mode, because the config cannot be trusted.
    throw new OracleConfigInvalidError(
      `Refusing to start: failed to load oracle feed config.\n${message}`
    );
  }

  const report = validateOracleConfig(loaded.config, {
    network: env.STELLAR_NETWORK ?? "testnet",
    env,
  });
  const summary = formatReport(report, loaded.origin);
  const strict = truthy(env.ORACLE_CONFIG_STRICT);
  const sandbox = truthy(env.SANDBOX_MODE);

  if (report.errors.length > 0 && !sandbox) {
    throw new OracleConfigInvalidError(
      `Refusing to start: oracle feed config is invalid (feed "${report.errors[0].feed}", field ${report.errors[0].code}).\n${summary}`,
      report
    );
  }

  if (strict && report.warnings.length > 0) {
    throw new OracleConfigInvalidError(
      `Refusing to start: oracle feed config is invalid (ORACLE_CONFIG_STRICT treats warnings as errors).\n${summary}`,
      report
    );
  }

  if (report.errors.length > 0 || report.warnings.length > 0) logger?.warn(summary);
  else logger?.log(summary);

  return { ...loaded, report };
}

/**
 * Runs {@link assertOracleConfigAtStartup} and, on failure, prints the
 * human-readable validation report to stderr and exits with a non-zero code
 * instead of letting a raw stack trace escape.
 */
export function runOracleConfigStartupCheck(
  env: NodeJS.ProcessEnv = process.env,
  logger?: StartupLogger,
  exit: (code: number) => never = (code) => process.exit(code)
): ValidatedOracleConfig {
  try {
    return assertOracleConfigAtStartup(env, logger);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    return exit(CLI_EXIT_CODES.CONFIG_ERROR);
  }
}
