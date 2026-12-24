import { describe, expect, it } from 'vitest';
import { envSchema, validateEnv } from './env.schema';

describe('env schema', () => {
  const baseEnv = {
    NODE_ENV: 'test',
    PORT: '3000',
    DATABASE_URL: 'postgres://user:password@localhost:5432/app',
  };

  it('defaults ORACLE_FEED_CONFIG_PATH when missing', () => {
    const parsed = envSchema.parse(baseEnv);
    expect(parsed.ORACLE_FEED_CONFIG_PATH).toBe('./config/oracle-feeds.json');
  });

  it('defaults ORACLE_FEED_CONFIG_PATH when empty', () => {
    const parsed = envSchema.parse({ ...baseEnv, ORACLE_FEED_CONFIG_PATH: '   ' });
    expect(parsed.ORACLE_FEED_CONFIG_PATH).toBe('./config/oracle-feeds.json');
  });

  it('accepts a valid ORACLE_FEED_CONFIG_PATH', () => {
    const parsed = envSchema.parse({ ...baseEnv, ORACLE_FEED_CONFIG_PATH: '/etc/oracle/feeds.json' });
    expect(parsed.ORACLE_FEED_CONFIG_PATH).toBe('/etc/oracle/feeds.json');
  });

  it('fails validation for a malformed ORACLE_FEED_CONFIG_PATH and names the variable', () => {
    expect(() => validateEnv({ ...baseEnv, ORACLE_FEED_CONFIG_PATH: 'bad\u0000path' })).toThrow(
      /ORACLE_FEED_CONFIG_PATH/,
    );
  });
});
