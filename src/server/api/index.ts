// Registers every router in routes/. The full API list is in README.md next to this file.
import { Router } from 'express';
import { apiMiddleware } from '../auth/index.ts';
import type { AppContext } from '../context.ts';
import { auctionsRouter } from './routes/auctions.ts';
import { authRouter } from './routes/auth.ts';
import { cancelRouter } from './routes/cancel.ts';
import { invitesRouter } from './routes/invites.ts';
import { joinRequestsRouter } from './routes/join-requests.ts';
import { listedRouter } from './routes/listed.ts';
import { notificationsRouter } from './routes/notifications.ts';
import { resultsRouter } from './routes/results.ts';
import { sellersRouter } from './routes/sellers.ts';
import { signupRouter } from './routes/signup.ts';
import { snapshotsRouter } from './routes/snapshots.ts';

const routers = [
  authRouter, // T04: /login, /logout, /me
  signupRouter, // T23: /signup
  auctionsRouter, // T05: create, edit, publish, list, accept-rules
  invitesRouter, // T05: invite create, validate, accept
  sellersRouter, // T05: profile, approve, reject
  cancelRouter, // T07: cancel
  snapshotsRouter, // T08: snapshot, seller home
  resultsRouter, // T11: override, results, CSV
  notificationsRouter, // L02: list, mark read
  listedRouter, // L03: listings, business name, reschedule
  joinRequestsRouter, // L03: join requests, owner list, approve, reject
];

export function createApiRouter(ctx: AppContext): Router {
  const router = Router();
  const middleware = apiMiddleware(ctx);
  if (middleware.length > 0) router.use(...middleware);
  for (const build of routers) router.use(build(ctx));
  return router;
}
