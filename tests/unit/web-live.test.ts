import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlaceBidInput } from '../../src/shared/schemas.ts';
import type { BidOutcome, JoinAck, Snapshot } from '../../src/shared/types.ts';
import { createBidder } from '../../src/web/pages/live/bidding.ts';
import { formatDuration, isClosingSoon, remainingMs } from '../../src/web/pages/live/format.ts';
import { createRoomClient, RETRY_MS, type RoomSocket, type RoomState } from '../../src/web/socket.ts';

const snap = (seq: number) => ({ seq, serverTime: '2026-12-07T00:00:00.000Z' }) as Snapshot;
const update = (seq: number) => ({ seq, serverTime: snap(seq).serverTime, snapshot: snap(seq) });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(fetched: () => Promise<Snapshot>) {
  const handlers = new Map<string, (arg?: unknown) => void>();
  const joins: ((err: Error | null, ack: JoinAck) => void)[] = [];
  const socket = {
    active: true,
    on: (event: string, fn: (arg?: unknown) => void) => handlers.set(event, fn),
    off: () => undefined,
    connect: vi.fn(),
    disconnect: vi.fn(),
    timeout: () => ({ emit: (_e: string, _p: unknown, ack: (typeof joins)[number]) => joins.push(ack) }),
  };
  let state!: RoomState;
  const doubt = vi.fn();
  createRoomClient({
    socket: socket as unknown as RoomSocket,
    auctionId: 'a',
    fetchSnapshot: fetched,
    onChange: (s) => (state = s),
    onAuthDoubt: doubt,
  }).start();
  const fire = (event: string, arg?: unknown) => handlers.get(event)!(arg);
  const connect = (seq: number) => {
    fire('connect');
    joins.at(-1)!(null, { ok: true, update: update(seq) });
  };
  return { fire, connect, joins, doubt, socket, state: () => state };
}

describe('room sync', () => {
  afterEach(() => vi.useRealTimers());

  it('is live only after the join ack, and again only after rejoining', () => {
    const room = setup(async () => snap(0));
    room.fire('connect');
    expect(room.state().live).toBe(false);
    room.joins[0]!(null, { ok: true, update: update(3) });
    expect(room.state().live).toBe(true);
    room.fire('disconnect', 'transport close');
    expect(room.state().live).toBe(false);
    expect(room.state().snapshot?.seq).toBe(3);
    room.connect(9);
    expect(room.state()).toMatchObject({ live: true, snapshot: { seq: 9 } });
  });

  it('applies the next seq and drops old ones', () => {
    const room = setup(async () => snap(0));
    room.connect(3);
    room.fire('auction:update', update(4));
    room.fire('auction:update', update(2));
    expect(room.state().snapshot?.seq).toBe(4);
  });

  it('fetches the snapshot on a gap and stays disabled until it covers every seq seen', async () => {
    const replies: ((s: Snapshot) => void)[] = [];
    const room = setup(() => new Promise((resolve) => replies.push(resolve)));
    room.connect(3);
    room.fire('auction:update', update(6));
    expect(room.state()).toMatchObject({ live: false, snapshot: { seq: 3 } });
    room.fire('auction:update', update(8));
    replies[0]!(snap(6));
    await tick();
    expect(room.state().live).toBe(false);
    replies[1]!(snap(8));
    await tick();
    expect(room.state()).toMatchObject({ live: true, snapshot: { seq: 8 } });
  });

  it('retries a failed resync and stays disabled meanwhile', async () => {
    vi.useFakeTimers();
    const fetched = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(snap(5));
    const room = setup(fetched);
    room.connect(1);
    room.fire('auction:update', update(5));
    await vi.advanceTimersByTimeAsync(0);
    expect(room.state().live).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(room.state()).toMatchObject({ live: true, snapshot: { seq: 5 } });
  });

  it('ignores a reply from an old connection and reconnects after a server disconnect', () => {
    vi.useFakeTimers();
    const room = setup(async () => snap(0));
    room.fire('connect');
    room.fire('disconnect', 'io server disconnect');
    room.joins[0]!(null, { ok: true, update: update(3) });
    expect(room.state().live).toBe(false);
    expect(room.doubt).toHaveBeenCalled();
    vi.advanceTimersByTime(RETRY_MS);
    expect(room.socket.connect).toHaveBeenCalledTimes(2);
  });
});

describe('bid submission', () => {
  const rejected = (reason: string) =>
    ({ accepted: false, reason, serverTime: 'now', nextValidPaise: null }) as BidOutcome;
  const accepted: BidOutcome = { accepted: true, seq: 2, serverTime: 'now', amountPaise: 9000 };

  function bidder(...replies: (BidOutcome | null)[]) {
    const sent: PlaceBidInput[] = [];
    let n = 0;
    const submit = createBidder({
      auctionId: 'a',
      newId: () => `id${++n}`,
      send: async (payload) => {
        sent.push(payload);
        return replies.at(sent.length - 1) ?? null;
      },
    });
    return { submit, sent };
  }

  it('reports accepted only from an accepted ack and sends rupee strings', async () => {
    const { submit, sent } = bidder(null, accepted);
    expect((await submit(9000, false)).kind).toBe('unknown');
    expect((await submit(9000, false)).kind).toBe('accepted');
    expect(sent[0]!.amount).toBe('90.00');
  });

  it('reuses the requestId only while the outcome is unknown', async () => {
    const { submit, sent } = bidder(null, rejected('rate_limited'), accepted, accepted);
    for (let i = 0; i < 4; i += 1) await submit(9000, false);
    expect(sent.map((p) => p.requestId)).toEqual(['id1', 'id1', 'id1', 'id2']);
  });

  it('uses a new requestId to confirm after needs_confirmation', async () => {
    const { submit, sent } = bidder(rejected('needs_confirmation'), accepted);
    expect((await submit(5000, false)).kind).toBe('confirm');
    await submit(5000, true);
    expect(sent[1]).toMatchObject({ requestId: 'id2', confirmedUnusual: true });
  });

  it('allows one bid in flight', async () => {
    const { submit, sent } = bidder(accepted);
    const first = submit(9000, false);
    expect((await submit(8000, false)).kind).toBe('busy');
    await first;
    expect(sent).toHaveLength(1);
  });
});

describe('live helpers', () => {
  it('counts down on server time', () => {
    const end = '2026-12-07T00:01:00.000Z';
    const now = Date.parse('2026-12-07T00:00:00.000Z');
    expect(remainingMs(end, 15_000, now)).toBe(45_000);
    expect(remainingMs(end, 90_000, now)).toBe(0);
    expect(formatDuration(45_000)).toBe('00:45');
    expect(formatDuration(3_661_000)).toBe('1:01:01');
  });

});

describe('closing soon flag', () => {
  it('is set only for a live auction with 1 ms to 2 minutes left', () => {
    expect(isClosingSoon('live', 120_000)).toBe(true);
    expect(isClosingSoon('live', 1)).toBe(true);
    expect(isClosingSoon('live', 120_001)).toBe(false);
    expect(isClosingSoon('live', 0)).toBe(false);
    expect(isClosingSoon('live', null)).toBe(false);
    expect(isClosingSoon('scheduled', 60_000)).toBe(false);
    expect(isClosingSoon('closed', 60_000)).toBe(false);
  });
});
