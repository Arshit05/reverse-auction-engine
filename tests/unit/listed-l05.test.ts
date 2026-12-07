// L05: pure logic behind the seller's listed-auction screens and the notification bell.
import { describe, expect, it, vi } from 'vitest';
import { joinRequestSchema } from '../../src/shared/schemas.ts';
import type { NotificationItem, NotificationList, SellerJoinRequest } from '../../src/shared/types.ts';
import {
  addPushed, createNotificationClient, emptyBell, markedRead, mergeFetched, notificationTarget, notificationText,
  type BellState,
} from '../../src/web/notifications.ts';
import { errorMessage, fieldErrors, serverFieldErrors } from '../../src/web/pages/setup/format.ts';
import { myStatusBadge, requestAuctionNote, requestsOutsideListing } from '../../src/web/pages/setup/listed-format.ts';
import type { RoomSocket } from '../../src/web/socket.ts';

const item = (id: string, patch: Partial<NotificationItem> = {}): NotificationItem => ({
  id, type: 'join_request_approved', auctionId: 'a1', params: { product: 'Steel' },
  createdAt: '2026-12-08T10:00:00.000Z', read: false, ...patch,
});

describe('notification list rules', () => {
  it('ignores a push already shown and counts unread once', () => {
    const once = addPushed(emptyBell, item('n1'));
    expect(addPushed(once, item('n1'))).toBe(once);
    expect(once.unreadCount).toBe(1);
    const read = markedRead(once, 'n1');
    expect(read.unreadCount).toBe(0);
    expect(markedRead(read, 'n1')).toBe(read);
  });

  it('merges a refetch with events seen while it was in flight, without duplicates', () => {
    const list = { items: [item('n2'), item('n1')], unreadCount: 2 };
    const merged = mergeFetched(emptyBell, list, [item('n2'), item('n3')], ['n1']);
    expect(merged.items.map((i) => i.id)).toEqual(['n3', 'n2', 'n1']);
    expect(merged.unreadCount).toBe(2);
  });

  it('writes plain text and picks the page to open', () => {
    expect(notificationText(item('n', { type: 'auction_waiting' }))).toBe('Steel did not start. Choose a new time.');
    expect(notificationText(item('n', { type: 'auction_rescheduled', params: { product: 'Steel', startAt: '2026-12-09T05:00:00.000Z' } })))
      .toMatch(/New start time for Steel: .*IST/);
    expect(notificationTarget(item('n', { type: 'join_request_received' }), 'buyer')).toBe('/buyer/auctions/a1/live');
    expect(notificationTarget(item('n'), 'seller')).toBe('/seller/auctions/a1/live');
    expect(notificationTarget(item('n', { type: 'join_request_rejected' }), 'seller')).toBe('/seller#my-requests');
    expect(notificationTarget(item('n', { type: 'auction_cancelled' }), 'seller')).toBe('/seller');
  });
});

describe('notification client', () => {
  it('refetches on every connect, so missed items appear exactly once', async () => {
    const handlers = new Map<string, (...args: never[]) => void>();
    const socket = {
      on: (event: string, handler: (...args: never[]) => void) => handlers.set(event, handler),
      off: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), active: true,
    };
    let list: NotificationList = { items: [], unreadCount: 0 };
    let state: BellState = emptyBell;
    const client = createNotificationClient({
      socket: socket as unknown as RoomSocket,
      fetchList: async () => list,
      postRead: async () => undefined,
      onChange: (next) => (state = next),
      stillSignedIn: async () => true,
    });
    const emit = (event: string, payload?: unknown) => (handlers.get(event) as (p: unknown) => void)(payload);
    client.start();
    emit('connect');
    emit('notification:new', item('n1'));
    await vi.waitFor(() => expect(state.items).toHaveLength(1));

    list = { items: [item('n3'), item('n2'), item('n1')], unreadCount: 3 };
    emit('connect');
    await vi.waitFor(() => expect(state.items).toHaveLength(3));
    emit('notification:new', item('n3'));
    expect(state.unreadCount).toBe(3);
    emit('notification:read', { id: 'n2' });
    await client.markRead('n1');
    expect(state.unreadCount).toBe(1);
    client.stop();
    expect(socket.disconnect).toHaveBeenCalled();
  });
});

describe('seller listed screens', () => {
  const request = (auctionId: string, status: SellerJoinRequest['status']): SellerJoinRequest => ({
    auctionId, status, buyerName: 'Acme', product: 'Steel', qty: 1, unit: 'kg', startAt: '', durationMin: 10,
    rejectReason: null, auctionStatus: 'open',
  });

  it('labels statuses and avoids showing a request twice', () => {
    expect(myStatusBadge('none')).toBeNull();
    expect(myStatusBadge('requested')?.label).toBe('Waiting for approval');
    expect(myStatusBadge('not_approved')?.label).toBe('Not approved');
    const requests = [request('a', 'requested'), request('b', 'not_approved'), request('c', 'approved')];
    expect(requestsOutsideListing(requests, [{ auctionId: 'a' }]).map((r) => r.auctionId)).toEqual(['b']);
    expect(requestAuctionNote({ status: 'requested', auctionStatus: 'waiting_new_time' })).toMatch(/new start time/);
    expect(requestAuctionNote({ status: 'not_approved', auctionStatus: 'started' })).toBeNull();
  });

  it('requires consent and shows server errors in plain words', () => {
    const profile = { companyName: 'Co', gstin: '27ABCDE1234F1Z5', contactName: 'N', contactPhone: '+911234567890' };
    expect(fieldErrors(joinRequestSchema, { profile, consent: false }).consent).toMatch(/Tick the box/);
    expect(serverFieldErrors({ error: 'invalid_input', fields: { profile: 'profile_required' } }).profile).toBe(
      'Enter your company details.',
    );
    expect(errorMessage('requests_closed')).toBe('Requests for this auction are closed.');
    expect(errorMessage('requests_full', 'This auction is not accepting more requests.')).toMatch(/not accepting/);
  });
});
