// Typed Socket.IO client and the room sync rules (ARCH section 6, FR-13, FR-14).
// `live` is true only when the socket is joined AND the state is known to be current;
// every action in the live rooms is disabled while it is false.
import { io, type Socket } from 'socket.io-client';
import type {
  AuctionUpdate, ClientToServerEvents, ErrorCode, ServerToClientEvents, Snapshot,
} from '../shared/types.ts';

export type RoomSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export function createSocket(): RoomSocket {
  // WebSocket only: browsers send no Origin header on same-origin polling GETs,
  // and the server refuses handshakes without the app's Origin (SEC-015).
  return io({ autoConnect: false, transports: ['websocket'] });
}

export const ACK_TIMEOUT_MS = 8000;
export const RETRY_MS = 2000;

export interface RoomState {
  snapshot: Snapshot | null;
  live: boolean;
  /** Server clock minus browser clock, from the latest applied update (countdown only). */
  clockOffsetMs: number;
  /** The server refused access to this room. */
  error: ErrorCode | null;
}

export const initialRoomState: RoomState = { snapshot: null, live: false, clockOffsetMs: 0, error: null };

export interface RoomClientOptions {
  socket: RoomSocket;
  auctionId: string;
  fetchSnapshot: () => Promise<Snapshot>;
  onChange: (state: RoomState) => void;
  /** The connection was refused or ended by the server: check whether the session still exists. */
  onAuthDoubt: () => void;
  now?: () => number;
}

export function createRoomClient(options: RoomClientOptions) {
  const { socket, auctionId, fetchSnapshot, onChange, onAuthDoubt, now = Date.now } = options;
  let state = initialRoomState;
  let joined = false;
  let syncing = false;
  let highestSeen = 0;
  let epoch = 0; // bumps on every (dis)connect so late replies from an old connection are ignored
  let stopped = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function set(patch: Partial<RoomState>) {
    if (stopped) return;
    state = { ...state, ...patch };
    state.live = joined && !syncing && state.snapshot !== null;
    onChange(state);
  }

  function later(work: () => void) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      work();
    }, RETRY_MS);
    timers.add(timer);
  }

  /** Never goes backwards: an older state than the one shown is dropped. */
  function apply(snapshot: Snapshot) {
    if (state.snapshot && snapshot.seq < state.snapshot.seq) return set({});
    set({ snapshot, clockOffsetMs: Date.parse(snapshot.serverTime) - now(), error: null });
  }

  function join() {
    const mine = epoch;
    socket.timeout(ACK_TIMEOUT_MS).emit('join_auction', { auctionId }, (err, ack) => {
      if (stopped || mine !== epoch) return;
      if (!err && ack.ok) {
        joined = true;
        apply(ack.update.snapshot);
        if (highestSeen > (state.snapshot?.seq ?? 0)) void resync();
        return;
      }
      if (!err && !ack.ok && (ack.error === 'forbidden' || ack.error === 'not_found')) {
        return set({ error: ack.error });
      }
      later(join);
    });
  }

  /** Fetches the full snapshot; actions stay disabled until it covers every seq seen. */
  async function resync(): Promise<void> {
    if (syncing) return;
    syncing = true;
    const mine = epoch;
    set({});
    try {
      const snapshot = await fetchSnapshot();
      if (stopped || mine !== epoch) return;
      syncing = false;
      apply(snapshot);
      if (highestSeen > snapshot.seq) void resync();
    } catch {
      if (stopped || mine !== epoch) return;
      later(() => {
        syncing = false;
        void resync();
      });
    }
  }

  function onUpdate(update: { seq: number; snapshot: Snapshot }) {
    highestSeen = Math.max(highestSeen, update.seq);
    // Before the join ack there is no baseline to compare with; the ack handler checks highestSeen.
    if (!joined || syncing) return;
    const last = state.snapshot?.seq;
    if (last !== undefined && update.seq <= last) return;
    if (last !== undefined && update.seq > last + 1) return void resync();
    apply(update.snapshot);
  }

  /** Forgets the current connection, including its pending timers and replies. */
  function reset() {
    epoch += 1;
    joined = false;
    syncing = false;
    timers.forEach(clearTimeout);
    timers.clear();
  }

  const onConnect = () => {
    reset();
    set({});
    join();
  };
  const onDisconnect = (reason: string) => {
    reset();
    set({});
    // After a server-side disconnect Socket.IO does not reconnect by itself.
    if (reason === 'io server disconnect') {
      onAuthDoubt();
      later(() => socket.connect());
    }
  };
  const onConnectError = () => {
    onAuthDoubt();
    if (!socket.active) later(() => socket.connect());
  };
  const onAuction = (update: AuctionUpdate) => onUpdate(update);

  return {
    start() {
      socket.on('connect', onConnect);
      socket.on('disconnect', onDisconnect);
      socket.on('connect_error', onConnectError);
      socket.on('auction:update', onAuction);
      socket.connect();
    },
    /** After an own HTTP action, in case the pushed update is lost. */
    refresh: () => (joined ? resync() : Promise.resolve()),
    /** Drops the transport (browser offline, or no reply to a bid); Socket.IO then reconnects. */
    drop() {
      socket.io.engine?.close();
    },
    stop() {
      stopped = true;
      reset();
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off('auction:update', onAuction);
      socket.disconnect();
    },
  };
}
