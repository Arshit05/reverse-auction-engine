import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.ts';
import { createContext } from '../../src/server/context.ts';
import { createLogger, safePath } from '../../src/server/logger.ts';

function setup(query: () => Promise<unknown> = async () => ({})) {
  const lines: string[] = [];
  const logger = createLogger({ write: (line: string) => void lines.push(line) });
  const config = {
    databaseUrl: 'postgres://unused', sessionSecret: 'x'.repeat(32),
    appOrigin: 'http://localhost:5173', port: 0, isProduction: false,
  };
  const ctx = createContext(config, { query } as unknown as Pool, logger);
  return { app: createApp(ctx), ctx, logger, lines };
}

describe('app', () => {
  it('reports health with security headers', async () => {
    const res = await request(setup().app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    const directives = String(res.headers['content-security-policy']).split(';').map((d) => d.trim());
    expect(directives).toContain("style-src 'self'");
    expect(directives).toContain("img-src 'self'");
    expect(directives).toContain("font-src 'self'");
    expect(directives).toContain("connect-src 'self' wss:");
    expect(res.headers['content-security-policy']).not.toMatch(/unsafe-inline|unsafe-eval|https:|data:/);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['strict-transport-security']).toContain('max-age=31536000');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('returns 503 without details when the database is down', async () => {
    const down = async () => {
      throw new Error('private-host');
    };
    const res = await request(setup(down).app).get('/healthz');
    expect(res.status).toBe(503);
    expect(res.text).not.toContain('private-host');
  });

  it('gives generic errors for unknown routes, bad JSON and large bodies', async () => {
    const { app, lines } = setup();
    expect((await request(app).get('/api/nope')).body).toEqual({ error: 'not_found' });
    const bad = await request(app).post('/api/x').type('json').send('{"password":"hunter2');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid_input' });
    const big = await request(app).post('/api/x').send({ a: 'x'.repeat(40_000) });
    expect(big.status).toBe(413);
    expect(lines.join('')).not.toContain('hunter2');
  });

  it('keeps tokens and secrets out of logs', async () => {
    const { app, logger, lines } = setup();
    await request(app).get('/api/invites/SECRETTOKEN/accept');
    logger.info({ password: 'hunter2', user: { token: 'abc123' } }, 'x');
    expect(lines.join('')).not.toMatch(/SECRETTOKEN|hunter2|abc123/);
    expect(safePath('/invite/abc')).toBe('/invite/[redacted]');
  });

  it('isolates failing commit listeners', () => {
    const { ctx } = setup();
    const seen: string[] = [];
    ctx.subscribe(() => {
      throw new Error('boom');
    });
    ctx.subscribe((id) => void seen.push(id));
    ctx.onCommit('a1');
    expect(seen).toEqual(['a1']);
  });
});
