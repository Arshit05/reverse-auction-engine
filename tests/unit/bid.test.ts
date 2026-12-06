// T06 input guard: malformed calls are rejected before any database access.
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { placeBid } from '../../src/server/engine/bid.ts';

const ID = '7f1c2a8e-4b1d-4c6e-9a51-2f0e3b6d8c10';

describe('placeBid input guard', () => {
  const connect = vi.fn();
  const onCommit = vi.fn();
  const deps = { pool: { connect } as unknown as Pool, onCommit };
  const actor = { userId: ID, ip: '127.0.0.1' };
  const valid = { auctionId: ID, amountPaise: 100, requestId: ID, confirmedUnusual: false };

  it.each([
    ['zero amount', { amountPaise: 0 }],
    ['fractional paise', { amountPaise: 1.5 }],
    ['above max', { amountPaise: 10 ** 13 + 1 }],
    ['NaN', { amountPaise: Number.NaN }],
    ['bad auction id', { auctionId: 'x' }],
    ['bad request id', { requestId: "1' OR '1'='1" }],
  ])('rejects %s', async (_name, patch) => {
    const outcome = await placeBid(deps, actor, { ...valid, ...patch });
    expect(outcome).toMatchObject({ accepted: false, reason: 'invalid_input', nextValidPaise: null });
    expect(Number.isNaN(Date.parse(outcome.serverTime))).toBe(false);
  });

  it('rejects a malformed actor id', async () => {
    expect(await placeBid(deps, { userId: 'nope', ip: '' }, valid)).toMatchObject({ reason: 'invalid_input' });
  });

  it('never touches the pool or the commit hook for invalid input', () => {
    expect(connect).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });
});
