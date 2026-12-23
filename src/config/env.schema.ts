import { z } from 'zod';

const DEFAULT_ORACLE_FEED_CONFIG_PATH = './config/oracle-feeds.json';

const oracleFeedConfigPathSchema = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === '' ? DEFAULT_ORACLE_FEED_CONFIG_PATH : value.trim()))
  .refine(
    (value) => {
      // Reject malformed paths: must be a non-empty string without null bytes or control characters
      if (typeof value !== 'string' || value.length === 0) return false;
      if (/[\u0000-\u001f]/.test(value)) return false;
      return true;
    },
    {
      message: 'ORACLE_FEED_CONFIG_PATH must be a valid file path',
    },
  );

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().url(),
  ORACLE_FEED_CONFIG_PATH: oracleFeedConfigPathSchema.describe(
    'Path to the oracle feed configuration file',
  ),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return result.data;
}

export const env = validateEnv();
