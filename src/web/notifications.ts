// Rev 9 notification bell logic (FR-79, ARCH 16.7). Pure state rules plus the socket client.
// The list is refetched on every connect and live pushes are merged by id (SEC-103).
// Text is composed here from type + params only (SEC-102) and rendered by React as text.
import type { Id, NotificationItem, NotificationList, NotificationType, Role } from '../shared/types.ts';
import { formatIST } from './pages/setup/format.ts';
import { RETRY_MS, type RoomSocket } from './socket.ts';

export interface BellState extends NotificationList {
  /** The latest item that arrived live, for the screen reader announcement. */
  announce: NotificationItem | null;
}

export const emptyBell: BellState = { items: [], unreadCount: 0, announce: null };

/** A live push; an id already shown is ignored, so nothing appears twice. */
export function addPushed(state: BellState, item: NotificationItem): BellState {
  if (state.items.some((known) => known.id === item.id)) return state;
  return {
    items: [item, ...state.items],
    unreadCount: state.unreadCount + (item.read ? 0 : 1),
    announce: item,
  };
}

export function markedRead(state: BellState, id: Id): BellState {
  if (!state.items.some((item) => item.id === id && !item.read)) return state;
  return {
    ...state,
    items: state.items.map((item) => (item.id === id ? { ...item, read: true } : item)),
    unreadCount: Math.max(0, state.unreadCount - 1),
  };
}

/** The fetched list replaces the shown one; whatever arrived while fetching is applied on top. */
export function mergeFetched(
  state: BellState, list: NotificationList, pushed: readonly NotificationItem[], read: Iterable<Id>,
): BellState {
  let next: BellState = { items: list.items, unreadCount: list.unreadCount, announce: state.announce };
  for (const item of pushed) next = addPushed(next, item);
  for (const id of read) next = markedRead(next, id);
  return next;
}

export interface NotificationClientOptions {
  socket: RoomSocket;
  fetchList: () => Promise<NotificationList>;
  postRead: (id: Id) => Promise<unknown>;
  onChange: (state: BellState) => void;
  /** False once the session has ended: stop trying to reconnect. */
  stillSignedIn: () => Promise<boolean>;
}

export function createNotificationClient(options: NotificationClientOptions) {
  const { socket, fetchList, postRead, onChange, stillSignedIn } = options;
  let state = emptyBell;
  let stopped = false;
  let latest = 0;
  /** Events seen while a fetch is in flight. */
  let during: { pushed: NotificationItem[]; read: Set<Id> } | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function set(next: BellState) {
    if (stopped || next === state) return;
    state = next;
    onChange(state);
  }

  function later(work: () => void) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      work();
    }, RETRY_MS);
    timers.add(timer);
  }

  async function refresh(): Promise<void> {
    const ticket = ++latest;
    during ??= { pushed: [], read: new Set() };
    try {
      const list = await fetchList();
      if (stopped || ticket !== latest) return;
      const seen = during;
      during = null;
      set(mergeFetched(state, list, seen?.pushed ?? [], seen?.read ?? []));
    } catch {
      if (stopped || ticket !== latest) return;
      later(() => void refresh());
    }
  }

  const reconnect = () =>
    later(() => {
      void stillSignedIn().then((signedIn) => {
        if (signedIn && !stopped) socket.connect();
      });
    });

  const onConnect = () => void refresh();
  // After a server-side disconnect or a refused handshake Socket.IO does not retry by itself.
  const onDisconnect = (reason: string) => {
    if (reason === 'io server disconnect') reconnect();
  };
  const onConnectError = () => {
    if (!socket.active) reconnect();
  };
  const onNew = (item: NotificationItem) => {
    during?.pushed.push(item);
    set(addPushed(state, item));
  };
  const onRead = ({ id }: { id: Id }) => {
    during?.read.add(id);
    // An item older than the shown list can still change the unread count.
    if (!state.items.some((item) => item.id === id)) return void refresh();
    set(markedRead(state, id));
  };

  return {
    start() {
      socket.on('connect', onConnect);
      socket.on('disconnect', onDisconnect);
      socket.on('connect_error', onConnectError);
      socket.on('notification:new', onNew);
      socket.on('notification:read', onRead);
      socket.connect();
    },
    async markRead(id: Id): Promise<void> {
      during?.read.add(id);
      set(markedRead(state, id));
      try {
        await postRead(id);
      } catch {
        void refresh(); // show what the server really holds
      }
    },
    stop() {
      stopped = true;
      timers.forEach(clearTimeout);
      timers.clear();
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off('notification:new', onNew);
      socket.off('notification:read', onRead);
      socket.disconnect();
    },
  };
}

const texts: Record<NotificationType, (product: string) => string> = {
  join_request_received: (p) => `New join request for ${p}.`,
  join_request_approved: (p) => `You are approved to join ${p}.`,
  join_request_rejected: (p) => `Your request to join ${p} was not approved.`,
  join_request_lapsed: (p) => `Your request to join ${p} was not approved before the start.`,
  auction_waiting: (p) => `${p} did not start. Choose a new time.`,
  auction_rescheduled: (p) => `New start time for ${p}.`,
  auction_cancelled: (p) => `The auction for ${p} was cancelled.`,
};

export function notificationText(item: NotificationItem): string {
  const product = item.params.product ?? 'an auction';
  if (item.type === 'auction_rescheduled' && item.params.startAt) {
    return `New start time for ${product}: ${formatIST(item.params.startAt)}.`;
  }
  return texts[item.type](product);
}

/**
 * Where opening an item goes (ARCH 16.7). A seller may not have access to the room (open request only),
 * so reschedule and cancel go to the seller home, which shows both invitations and requests.
 */
export function notificationTarget(item: NotificationItem, role: Role): string {
  const id = encodeURIComponent(item.auctionId);
  if (role === 'buyer') return `/buyer/auctions/${id}/live`;
  if (item.type === 'join_request_approved') return `/seller/auctions/${id}/live`;
  if (item.type === 'join_request_rejected' || item.type === 'join_request_lapsed') return '/seller#my-requests';
  return '/seller';
}

export function bellLabel(unread: number): string {
  return `Notifications, ${unread} unread`;
}
