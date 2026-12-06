import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express, { type ErrorRequestHandler, type Express } from 'express';
import helmet from 'helmet';
import type { ApiError } from '../shared/types.ts';
import { createApiRouter } from './api/index.ts';
import type { AppContext } from './context.ts';
import { safePath } from './logger.ts';

export const JSON_BODY_LIMIT = '32kb'; // SEC-046

export function createApp(ctx: AppContext, webRoot?: string): Express {
  const app = express();
  app.set('trust proxy', 1); // behind Render's TLS edge (SEC-062)

  app.use(
    helmet({
      contentSecurityPolicy: {
        // Strict list from SEC-044 only: no helmet defaults (no 'unsafe-inline', https: or data: sources).
        useDefaults: false,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'"],
          'img-src': ["'self'"],
          'font-src': ["'self'"],
          'object-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          'connect-src': ["'self'", 'wss:'],
          'base-uri': ["'self'"],
          'form-action': ["'self'"],
        },
      },
      strictTransportSecurity: { maxAge: 31_536_000 },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  app.use((req, res, next) => {
    const started = Date.now();
    const requestId = randomUUID();
    const path = safePath(req.path);
    res.locals.requestId = requestId;
    res.on('finish', () => {
      if (path === '/healthz') return;
      ctx.logger.info(
        { requestId, method: req.method, path, status: res.statusCode, ms: Date.now() - started },
        'request',
      );
    });
    next();
  });

  app.get('/healthz', async (_req, res) => {
    try {
      await ctx.pool.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.use('/api', express.json({ limit: JSON_BODY_LIMIT }), createApiRouter(ctx));
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' } satisfies ApiError);
  });

  // webRoot is a fixed build path chosen by index.ts, never user input.
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (webRoot && existsSync(join(webRoot, 'index.html'))) {
    app.use(express.static(webRoot));
    app.use((req, res, next) => {
      if (req.method !== 'GET') return next();
      res.sendFile('index.html', { root: webRoot });
    });
  }

  app.use(errorHandler(ctx));
  return app;
}

/** Generic codes only (SEC-048). Client errors are not logged: parser messages can quote the body. */
export function errorHandler(ctx: AppContext): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = (err as { status?: unknown } | null)?.status;
    if (status === 413) {
      res.status(413).json({ error: 'payload_too_large' } satisfies ApiError);
    } else if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: 'invalid_input' } satisfies ApiError);
    } else {
      const e = err as { name?: string; code?: string; stack?: string } | null;
      ctx.logger.error(
        { requestId: res.locals.requestId, errName: e?.name, errCode: e?.code, stack: e?.stack },
        'unhandled error',
      );
      res.status(500).json({ error: 'internal_error' } satisfies ApiError);
    }
  };
}
