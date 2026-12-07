// T07: every 500 ms (and once at startup) start and close due auctions (ARCH section 7, FR-15).
// Each auction is handled in its own locked transaction that re-checks the condition, so the
// candidate query below may be stale without harm. After a restart, overdue auctions close on
// the first tick with closed_at = actual close time; end_at is never changed (NFR-03).
import type { Id } from '../shared/types.ts';
import type { AppContext } from './context.ts';
import { closeIfDue, startIfDue } from './engine/close.ts';

export const SWEEP_INTERVAL_MS = 500;

/** `notify` pushes start-check notifications after commit (ARCH 16.7); optional for tests. */
type SweepDeps = Pick<AppContext, 'pool' | 'onCommit' | 'logger'> & Partial<Pick<AppContext, 'notify'>>;

/** One pass. Errors on one auction are logged and do not stop the others. */
export async function sweepOnce(ctx: SweepDeps): Promise<void> {
  const due = await ctx.pool.query<{ id: Id }>(
    `SELECT id FROM auctions
      WHERE (state = 'scheduled' AND start_at <= clock_timestamp())
         OR (state = 'live' AND end_at <= clock_timestamp())
      ORDER BY end_at`,
  );
  for (const { id } of due.rows) {
    try {
      // A scheduled auction whose end already passed (process was down) goes live, then closes.
      const started = await startIfDue(ctx, id);
      // Ids and counts only (SEC-050).
      if (started?.state === 'waiting') {
        ctx.logger.info({ auctionId: id, approvedCount: started.approvedCount }, 'auction_start_deferred');
      }
      await closeIfDue(ctx, id);
    } catch (err) {
      ctx.logger.error({ auctionId: id, errName: (err as Error).name }, 'sweeper failed on auction');
    }
  }
}

/** Starts the sweeper. Ticks never overlap. Returns a function that stops it. */
export function startSweeper(ctx: SweepDeps): () => void {
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    const began = Date.now();
    try {
      await sweepOnce(ctx);
    } catch (err) {
      ctx.logger.error({ errName: (err as Error).name }, 'sweeper pass failed');
    } finally {
      running = false;
      const lagMs = Date.now() - began;
      if (lagMs > SWEEP_INTERVAL_MS) ctx.logger.warn({ lagMs }, 'sweeper pass slower than interval');
    }
  };
  void tick(); // startup pass: close overdue auctions immediately
  const timer = setInterval(() => void tick(), SWEEP_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
