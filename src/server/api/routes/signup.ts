// T23: POST /signup (path relative to /api). Self sign-up for buyer or seller (SEC-080..085).
import { Router } from 'express';
import { SIGNUP_NOTICE_VERSION, signupSchema } from '../../../shared/schemas.ts';
import type { Id, Me, Role } from '../../../shared/types.ts';
import { writeAudit } from '../../audit.ts';
import { checkPasswordPolicy, hashPassword } from '../../auth/password.ts';
import { currentUser, regenerateSession, saveSession } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { withTransaction } from '../../db.ts';
import { parseInput, sendError } from '../http.ts';

export function signupRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  // API: POST /api/signup
  router.post('/signup', async (req, res) => {
    // 1. Schema: strict, role enum, notice acknowledged. Nothing here touches the database.
    const parsed = parseInput(signupSchema, req.body);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const { email, password, role, acceptNotice } = parsed.data;

    // 2. Password policy (SEC-081).
    const problem = checkPasswordPolicy(password, email);
    if (problem) return sendError(res, 'invalid_input', { password: problem });

    // 3. Limits (SEC-082): valid requests only, taken before any argon2 work.
    if (!ctx.limits.signup.take(req.ip ?? '', { global: true })) return sendError(res, 'rate_limited');
    if (currentUser(req)) return sendError(res, 'already_signed_in');

    // 4. Hash first, then the insert, so a duplicate email costs the same time as a new one (SEC-083).
    const passwordHash = await hashPassword(password);
    const userId = await withTransaction(pool, async (client): Promise<Id | null> => {
      const ins = await client.query<{ id: Id }>(
        `INSERT INTO users (email, password_hash, role, created_via) VALUES ($1, $2, $3, 'signup')
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [email, passwordHash, role satisfies Role],
      );
      const id = ins.rows[0]?.id ?? null;
      if (!id) return null;
      // No email and no password in the audit data (SEC-050, SEC-080).
      await writeAudit(client, {
        type: 'account_created', actorUserId: id, ip: req.ip,
        data: { role, via: 'signup', noticeVersion: acceptNotice && SIGNUP_NOTICE_VERSION },
      });
      return id;
    });
    if (!userId) return sendError(res, 'email_taken'); // never reveals the existing role (SEC-083)

    // Same code path as login (SEC-085): new session id before the identity is set. Role from the row.
    await regenerateSession(req);
    req.session.userId = userId;
    req.session.role = role;
    req.session.authAt = Date.now();
    await saveSession(req);
    res.status(201).json({ id: userId, email, role } satisfies Me);
  });

  return router;
}
