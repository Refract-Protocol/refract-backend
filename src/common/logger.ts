import * as winston from "winston";
import { WinstonModule, utilities } from "nest-winston";

/**
 * Shared Winston instance, wired into Nest via `nest-winston` so
 * `Logger.log(...)` calls across the app (and Nest's own internal
 * lifecycle logs) go through the same formatter/transport as before the
 * NestJS migration — colorized, timestamped, single-line console output.
 */
export const winstonLogger = WinstonModule.createLogger({
  level: process.env.LOG_LEVEL || "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.ms(),
    utilities.format.nestLike("Refract", { colors: true, prettyPrint: true })
  ),
  transports: [new winston.transports.Console()],
});

/**
 * Emits a warning through the shared logger. Exposed as a small helper so
 * callers (e.g. the leader elector) can report non-fatal failures without
 * depending on the Nest `Logger` instance directly.
 */
export function logWarning(message: string, context?: string): void {
  winstonLogger.warn(message, context);
}

/**
 * Emits an error through the shared logger. Exposed as a small helper so
 * callers (e.g. the oracle admin audit writer) can report failures without
 * depending on the Nest `Logger` instance directly.
 */
export function logError(message: string, context?: string): void {
  winstonLogger.error(message, context);
}
