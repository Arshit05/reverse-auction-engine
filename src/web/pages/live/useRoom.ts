// React binding for one live room: one socket per mounted room.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import type { BidOutcome, Id, Snapshot } from '../../../shared/types.ts';
import type { PlaceBidInput } from '../../../shared/schemas.ts';
import { api, ApiRequestError } from '../../api.ts';
import {
  ACK_TIMEOUT_MS, createRoomClient, createSocket, initialRoomState, type RoomSocket, type RoomState,
} from '../../socket.ts';

export function useRoom(auctionId: Id) {
  const navigate = useNavigate();
  const [state, setState] = useState<RoomState>(initialRoomState);
  const socketRef = useRef<RoomSocket | null>(null);
  const clientRef = useRef<ReturnType<typeof createRoomClient> | null>(null);

  useEffect(() => {
    const socket = createSocket();
    const client = createRoomClient({
      socket,
      auctionId,
      fetchSnapshot: () => api<Snapshot>('GET', `/auctions/${encodeURIComponent(auctionId)}/snapshot`),
      onChange: setState,
      onAuthDoubt: () => {
        api('GET', '/me').catch((e: unknown) => {
          if (e instanceof ApiRequestError && e.status === 401) void navigate('/login', { replace: true });
        });
      },
    });
    socketRef.current = socket;
    clientRef.current = client;
    const offline = () => client.drop();
    window.addEventListener('offline', offline);
    client.start();
    return () => {
      window.removeEventListener('offline', offline);
      client.stop();
    };
  }, [auctionId, navigate]);

  const refresh = useCallback(() => void clientRef.current?.refresh(), []);

  const sendBid = useCallback((payload: PlaceBidInput) => {
    return new Promise<BidOutcome | null>((resolve) => {
      const socket = socketRef.current;
      // Never emit while disconnected: Socket.IO would buffer the bid and send it later.
      if (!socket?.connected) return resolve(null);
      socket.timeout(ACK_TIMEOUT_MS).emit('place_bid', payload, (err, outcome) => {
        if (err) clientRef.current?.drop();
        resolve(err ? null : outcome);
      });
    });
  }, []);

  return { ...state, refresh, sendBid };
}
