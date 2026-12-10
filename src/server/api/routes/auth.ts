// T04: POST /login, POST /logout, GET /me (paths relative to /api).
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { loginSchema } from '../../../shared/schemas.ts';
import type { ApiError, Id, Me, Role } from '../../../shared/types.ts';
import { writeAudit } from '../../audit.ts';
import { requireAuth } from '../../auth/guards.ts';
import { hashPassword, verifyPassword } from '../../auth/password.ts';
import {
  currentUser, destroySession, regenerateSession, saveSession,
  sessionCookieName, sessionCookieOptions,
} from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';

interface UserRow { id: Id; email: string; role: Role; password_hash: string }

export function authRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;
  // Unknown emails are verified against this hash so timing matches a real account (SEC-003).
  let dummyHash: Promise<string> | undefined;
  const dummy = () => (dummyHash ??= hashPassword(randomBytes(24).toString('base64url')));

  // API: POST /api/login
  router.post('/login', ...ctx.limits.login, async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'invalid_input' } satisfies ApiError);
    const { email, password } = parsed.data;

    const found = await pool.query<UserRow>(
      'SELECT id, email, role, password_hash FROM users WHERE email = $1',
      [email],
    );
    const user = found.rows[0];
    let ok = false;
    if (user) ok = await verifyPassword(user.password_hash, password);
    else await verifyPassword(await dummy(), password);

    if (!user || !ok) {
      await writeAudit(pool, { type: 'login_failed', data: user ? { userId: user.id } : {}, ip: req.ip });
      return void res.status(401).json({ error: 'invalid_credentials' } satisfies ApiError);
    }

    await regenerateSession(req); // new session id on login (SEC-005)
    req.session.userId = user.id;
    req.session.role = user.role;
    req.session.authAt = Date.now();
    await saveSession(req);
    await writeAudit(pool, { type: 'login_succeeded', actorUserId: user.id, ip: req.ip });
    res.json({ id: user.id, email: user.email, role: user.role } satisfies Me);
  });

  // API: POST /api/logout
  router.post('/logout', async (req, res) => {
    const endedSession = currentUser(req) ? req.sessionID : null;
    await destroySession(req);
    // SEC-103: this session's sockets are disconnected at once, after the store row is gone.
    if (endedSession) ctx.sessionEnded(endedSession);
    res.clearCookie(sessionCookieName(ctx.config.isProduction), sessionCookieOptions(ctx.config.isProduction));
    res.status(204).end();
  });

  // API: GET /api/me
  router.get('/me', requireAuth, async (req, res) => {
    const user = currentUser(req);
    const found = await pool.query<Me & { display_name: string | null }>(
      'SELECT id, email, role, display_name FROM users WHERE id = $1', [user?.id],
    );
    const me = found.rows[0];
    if (!me) {
      await destroySession(req);
      return void res.status(401).json({ error: 'unauthenticated' } satisfies ApiError);
    }
    // Rev 9 (FR-74): buyers see their business name; sellers' payload is unchanged.
    const body: Me = me.role === 'buyer'
      ? { id: me.id, email: me.email, role: me.role, displayName: me.display_name }
      : { id: me.id, email: me.email, role: me.role };
    res.json(body);
  });

  return router;
}
