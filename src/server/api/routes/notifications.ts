// L02 (rev 9, FR-79): GET /notifications and POST /notifications/:id/read (paths relative to /api).
// Own rows only, filtered by the session user id; another user's id and an unknown id get the same
// 404 (SEC-101). Items carry only the SEC-102 allow-list (toItem).
import { Router } from 'express';
import { z } from 'zod';
import { idSchema } from '../../../shared/schemas.ts';
import type { Id, NotificationList } from '../../../shared/types.ts';
import { requireAuth } from '../../auth/guards.ts';
import { currentUser } from '../../auth/session.ts';
import type { AppContext } from '../../context.ts';
import { NOTIFICATION_COLUMNS, toItem, type NotificationRow } from '../../notifications.ts';
import { parseInput, sendError } from '../http.ts';

export const NOTIFICATIONS_DEFAULT_LIMIT = 20;
export const NOTIFICATIONS_MAX_LIMIT = 50;

/** Query string: strict, so unknown keys are a 400. `before` is a keyset cursor (an item id). */
export const notificationsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(NOTIFICATIONS_MAX_LIMIT).default(NOTIFICATIONS_DEFAULT_LIMIT),
  before: idSchema.optional(),
});
const emptyBodySchema = z.strictObject({});

export function notificationsRouter(ctx: AppContext): Router {
  const router = Router();
  const { pool } = ctx;

  // API: GET /api/notifications
  router.get('/notifications', requireAuth, async (req, res) => {
    const parsed = parseInput(notificationsQuerySchema, req.query);
    if (!parsed.ok) return void res.status(400).json(parsed.error);
    const userId = currentUser(req)!.id;
    const { limit, before } = parsed.data;
    // Newest first on (created_at, id). A cursor that is not the caller's own row matches nothing.
    const items = await pool.query<NotificationRow>(
      `SELECT ${NOTIFICATION_COLUMNS} FROM notifications n
        WHERE n.user_id = $1
          AND ($2::uuid IS NULL OR (n.created_at, n.id) <
               (SELECT c.created_at, c.id FROM notifications c WHERE c.id = $2 AND c.user_id = $1))
        ORDER BY n.created_at DESC, n.id DESC
        LIMIT $3`,
      [userId, before ?? null, limit],
    );
    const unread = await pool.query<{ count: string }>(
      'SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL',
      [userId],
    );
    res.set('Cache-Control', 'no-store');
    res.json({
      items: items.rows.map(toItem),
      unreadCount: Number(unread.rows[0]!.count),
    } satisfies NotificationList);
  });

  // API: POST /api/notifications/:id/read
  router.post('/notifications/:id/read', requireAuth, async (req, res) => {
    const userId = currentUser(req)!.id;
    const id = String(req.params.id);
    if (!idSchema.safeParse(id).success) return sendError(res, 'not_found');
    const body = parseInput(emptyBodySchema, req.body ?? {});
    if (!body.ok) return void res.status(400).json(body.error);

    const marked = await pool.query<{ id: Id }>(
      `UPDATE notifications SET read_at = clock_timestamp()
        WHERE id = $1 AND user_id = $2 AND read_at IS NULL RETURNING id`,
      [id, userId],
    );
    if (marked.rowCount) {
      ctx.notifyRead(userId, id);
      return void res.status(204).end();
    }
    // Idempotent for an own item already read; anything else is the same 404 (SEC-101).
    const own = await pool.query('SELECT 1 FROM notifications WHERE id = $1 AND user_id = $2', [id, userId]);
    if (own.rowCount) return void res.status(204).end();
    sendError(res, 'not_found');
  });

  return router;
}
