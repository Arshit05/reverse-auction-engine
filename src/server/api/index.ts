// Fixed router registration. Later tasks edit only their own router file.
import { Router } from 'express';
import { apiMiddleware } from '../auth/index.ts';
import type { AppContext } from '../context.ts';
import { auctionsRouter } from './auctions.ts';
import { authRouter } from './auth.ts';
import { cancelRouter } from './cancel.ts';
import { invitesRouter } from './invites.ts';
import { joinRequestsRouter } from './join-requests.ts';
import { listedRouter } from './listed.ts';
import { notificationsRouter } from './notifications.ts';
import { resultsRouter } from './results.ts';
import { sellersRouter } from './sellers.ts';
import { signupRouter } from './signup.ts';
import { snapshotsRouter } from './snapshots.ts';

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
