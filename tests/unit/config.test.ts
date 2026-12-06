import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig, scrubMigrationUrl } from '../../src/server/config.ts';

const env = {
  DATABASE_URL: 'postgres://localhost:5432/db',
  SESSION_SECRET: 'x'.repeat(32),
  APP_ORIGIN: 'http://localhost:5173',
};

describe('loadConfig', () => {
  it('sign-up limit multiplier: default 1, honoured outside production, forced to 1 in production', () => {
    expect(loadConfig(env).signupLimitMultiplier).toBe(1);
    expect(loadConfig({ ...env, DEV_SIGNUP_LIMIT_MULTIPLIER: '20' }).signupLimitMultiplier).toBe(20);
    const prod = { ...env, NODE_ENV: 'production', APP_ORIGIN: 'https://example.com', DEV_SIGNUP_LIMIT_MULTIPLIER: '20' };
    expect(loadConfig(prod).signupLimitMultiplier).toBe(1);
    expect(() => loadConfig({ ...env, DEV_SIGNUP_LIMIT_MULTIPLIER: '0' })).toThrow('DEV_SIGNUP_LIMIT_MULTIPLIER');
  });

  it('accepts a complete environment', () => {
    expect(loadConfig({ ...env, PORT: '' })).toMatchObject({ port: 3000, isProduction: false });
  });

  it.each(['DATABASE_URL', 'SESSION_SECRET', 'APP_ORIGIN'])('requires %s', (name) => {
    expect(() => loadConfig({ ...env, [name]: undefined })).toThrow(name);
  });

  it('rejects a short secret without echoing it', () => {
    const short = 'q'.repeat(31);
    expect(() => loadConfig({ ...env, SESSION_SECRET: short })).toThrow(/: SESSION_SECRET$/);
  });

  it('requires an https origin in production', () => {
    expect(() => loadConfig({ ...env, NODE_ENV: 'production' })).toThrow('APP_ORIGIN');
  });
});

describe('owner-role URL (CR-1)', () => {
  it('is not part of the config', () => {
    const config = loadConfig({ ...env, MIGRATION_DATABASE_URL: 'postgres://owner:secret@localhost/db' });
    expect(JSON.stringify(config)).not.toContain('owner');
    expect(JSON.stringify(config)).not.toContain('secret');
  });

  it('is removed from the environment at startup', () => {
    const e: Record<string, string | undefined> = {
      ...env,
      MIGRATION_DATABASE_URL: 'postgres://o:p@h/db',
      TEST_MIGRATION_DATABASE_URL: 'postgres://o:p@h/db',
    };
    scrubMigrationUrl(e);
    expect(e).not.toHaveProperty('MIGRATION_DATABASE_URL');
    expect(e).not.toHaveProperty('TEST_MIGRATION_DATABASE_URL');
    expect(e.DATABASE_URL).toBe(env.DATABASE_URL);
  });

  it('is gone from process.env when the server starts', () => {
    const src = readFileSync('src/server/index.ts', 'utf8');
    expect(src.indexOf('scrubMigrationUrl(process.env)')).toBeGreaterThan(-1);
    expect(src.indexOf('scrubMigrationUrl(process.env)')).toBeLessThan(src.indexOf('loadConfig(process.env)'));
  });
});

describe('server start', () => {
  it('refuses to start without secrets', () => {
    const result = spawnSync(process.execPath, ['src/server/index.ts'], {
      env: { SystemRoot: process.env.SystemRoot },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('DATABASE_URL, SESSION_SECRET, APP_ORIGIN');
  }, 30_000);
});
