// T08: Socket.IO layer (ARCH section 6). Session auth and Origin check at the handshake
// (SEC-011, SEC-015); every event re-checks the session and auction access from the DB (SEC-010);
// payloads are zod-validated (SEC-040) and rate limited (SEC-046); snapshots are built per
// recipient by engine/snapshot.ts (SEC-030).
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { Session, SessionData } from 'express-session';
import { Server, type Socket } from 'socket.io';
import { joinAuctionSchema, placeBidSchema } from '../../shared/schemas.ts';
import type {
  BidOutcome, BidRejectReason, ClientToServerEvents, ErrorCode, JoinAck, PlaceBid, ServerToClientEvents,
} from '../../shared/types.ts';
import { checkAuctionAccess } from '../auth/guards.ts';
import { ABSOLUTE_TIMEOUT_MS, enforceAbsoluteTimeout, sessionMiddleware, type SessionUser } from '../auth/session.ts';
import type { AppContext } from '../context.ts';
import { placeBid as enginePlaceBid } from '../engine/bid.ts';
import { getSnapshot } from '../engine/snapshot.ts';
import { buyerRoom, createBroadcaster, sellerRoom, toUpdate, userRoom } from './broadcast.ts';
import { BID_RATE, JOIN_RATE, MAX_SOCKETS_PER_USER_PER_AUCTION, TokenBucket } from './rate.ts';

interface SocketData {
  user: SessionUser;
  ip: string;
  auctionRoom: string | null;
  bidBucket: TokenBucket;
  joinBucket: TokenBucket;
}

export type RealtimeServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
type AppSocket = Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;
type SessionRequest = IncomingMessage & { session?: Session & Partial<SessionData> };
type EngineMiddleware = (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;

export interface RealtimeDeps {
  /** Injectable for tests; defaults to the T06 engine. */
  placeBid: PlaceBid;
}

/** Same rule as Express `trust proxy` = 1 (SEC-062): the right-most X-Forwarded-For entry. */
export function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const value = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  const last = value?.split(',').pop()?.trim();
  if (last && isIP(last)) return last;
  return req.socket.remoteAddress ?? '';
}

function sessionUser(req: SessionRequest): SessionUser | null {
  const s = req.session;
  return s?.userId && s.role ? { id: s.userId, role: s.role } : null;
}

/** Re-reads the session from the store: logout, expiry and the absolute timeout end socket access. */
function sessionStillValid(socket: AppSocket): Promise<boolean> {
  const s = (socket.request as SessionRequest).session;
  if (!s) return Promise.resolve(false);
  return new Promise((resolve) => {
    s.reload((err: unknown) => {
      const fresh = (socket.request as SessionRequest).session;
      const valid =
        !err &&
        fresh?.userId === socket.data.user.id &&
        typeof fresh.authAt === 'number' &&
        Date.now() - fresh.authAt <= ABSOLUTE_TIMEOUT_MS;
      resolve(valid);
    });
  });
}

const rejection = (reason: BidRejectReason): BidOutcome => ({
  accepted: false, reason, serverTime: new Date().toISOString(), nextValidPaise: null,
});

export function attachRealtime(
  httpServer: HttpServer,
  ctx: AppContext,
  deps: RealtimeDeps = { placeBid: enginePlaceBid },
): RealtimeServer {
  const io: RealtimeServer = new Server(httpServer, {
    maxHttpBufferSize: 16 * 1024, // SEC-046
    serveClient: false,
    // No `cors` option: same origin only. Cross-origin handshakes are refused here (SEC-015), and
    // handshakes without a signed-in session too (SEC-011). Runs after the engine middlewares below.
    allowRequest: (req, callback) => {
      const allowed = req.headers.origin === ctx.config.appOrigin && sessionUser(req as SessionRequest) !== null;
      callback(allowed ? null : 'forbidden', allowed);
    },
  });

  // Loads the session (same middleware and store as HTTP) before allowRequest runs.
  io.engine.use(sessionMiddleware(ctx) as unknown as EngineMiddleware);
  io.engine.use(enforceAbsoluteTimeout() as unknown as EngineMiddleware);

  const rooms = {
    size: (room: string) => io.sockets.adapter.rooms.get(room)?.size ?? 0,
    emit: (room: string, update: Parameters<ServerToClientEvents['auction:update']>[0]) =>
      void io.to(room).emit('auction:update', update),
  };
  const broadcaster = createBroadcaster(ctx.pool, rooms, ctx.logger);
  ctx.subscribe((auctionId) => void broadcaster.notify(auctionId));
  httpServer.once('close', () => broadcaster.stop());

  io.use((socket, next) => {
    const user = sessionUser(socket.request as SessionRequest);
    if (!user) return next(new Error('unauthenticated'));
    socket.data = {
      user,
      ip: clientIp(socket.request),
      auctionRoom: null,
      bidBucket: new TokenBucket(BID_RATE.perSec, BID_RATE.burst),
      joinBucket: new TokenBucket(JOIN_RATE.perSec, JOIN_RATE.burst),
    };
    next();
  });

  io.on('connection', (socket) => {
    void socket.join(userRoom(socket.data.user.id));
    socket.on('join_auction', (payload, ack) => {
      if (typeof ack !== 'function') return;
      handleJoin(socket, payload).then(ack, (err: unknown) => {
        logFailure(err, 'join_auction failed');
        ack({ ok: false, error: 'service_unavailable' });
      });
    });
    socket.on('place_bid', (payload, ack) => {
      if (typeof ack !== 'function') return;
      void handleBid(socket, payload).then((outcome) => {
        if (outcome) ack(outcome);
      });
    });
  });

  function logFailure(err: unknown, message: string) {
    ctx.logger.error({ errName: (err as Error | null)?.name, errCode: (err as { code?: string } | null)?.code }, message);
  }

  async function handleJoin(socket: AppSocket, payload: unknown): Promise<JoinAck> {
    const fail = (error: ErrorCode): JoinAck => ({ ok: false, error });
    if (!socket.data.joinBucket.take()) return fail('rate_limited');
    const parsed = joinAuctionSchema.safeParse(payload);
    if (!parsed.success) return fail('invalid_input');
    if (!(await sessionStillValid(socket))) {
      socket.disconnect(true);
      return fail('unauthenticated');
    }
    const { user } = socket.data;
    const auctionId = parsed.data.auctionId;
    const access = await checkAuctionAccess(ctx.pool, auctionId, user);
    if (access === 'forbidden') return fail('forbidden');
    if (access === 'not_found') return fail('not_found');

    // The room is chosen by the server from the session role, never by the client (SEC-011).
    const room = user.role === 'buyer' ? buyerRoom(auctionId) : sellerRoom(auctionId, user.id);
    if (socket.data.auctionRoom !== room) {
      if (rooms.size(room) >= MAX_SOCKETS_PER_USER_PER_AUCTION) return fail('rate_limited');
      if (socket.data.auctionRoom) await socket.leave(socket.data.auctionRoom);
      // Join before reading, so no commit between the read and the join is missed.
      await socket.join(room);
      socket.data.auctionRoom = room;
    }
    const snapshot = await getSnapshot(ctx.pool, user, auctionId);
    if (!snapshot) {
      await socket.leave(room);
      socket.data.auctionRoom = null;
      return fail('not_found'); // e.g. a seller and a draft auction
    }
    return { ok: true, update: toUpdate(snapshot) };
  }

  /** Returns the ack, or null when the socket was disconnected for an ended session. */
  async function handleBid(socket: AppSocket, payload: unknown): Promise<BidOutcome | null> {
    if (!socket.data.bidBucket.take()) return rejection('rate_limited');
    const parsed = placeBidSchema.safeParse(payload);
    if (!parsed.success) return rejection('invalid_input');
    const { user, ip } = socket.data;
    if (user.role !== 'seller') return rejection('not_invited');
    try {
      if (!(await sessionStillValid(socket))) {
        socket.disconnect(true);
        return null;
      }
      // The engine re-checks invitation, approval, T&C, state and time under the row lock.
      return await deps.placeBid(ctx, { userId: user.id, ip }, {
        auctionId: parsed.data.auctionId,
        amountPaise: parsed.data.amount,
        requestId: parsed.data.requestId,
        confirmedUnusual: parsed.data.confirmedUnusual,
      });
    } catch (err) {
      // Nothing was committed (T06 contract); the client may retry with the same requestId.
      logFailure(err, 'place_bid failed');
      return rejection('service_unavailable');
    }
  }

  return io;
}
