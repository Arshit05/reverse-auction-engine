// Notification bell for both roles (FR-79). One socket while a signed-in page is shown; pages reload
// their own data when useNotificationSignal changes. Classes only, text escaped by React (SEC-044).
import {
  createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode,
} from 'react';
import { useNavigate } from 'react-router';
import type { Id, NotificationList, NotificationType, Role } from '../../shared/types.ts';
import { api, ApiRequestError } from '../api.ts';
import {
  bellLabel, createNotificationClient, emptyBell, notificationTarget, notificationText, type BellState,
} from '../notifications.ts';
import { formatIST } from '../pages/setup/format.ts';
import { createSocket } from '../socket.ts';

type Bell = BellState & { markRead: (id: Id) => void };

const BellContext = createContext<Bell>({ ...emptyBell, markRead: () => undefined });

/** `account` is the signed-in email, or null. Items of one account are never shown to another. */
export function NotificationsProvider({ account, children }: { account: string | null; children: ReactNode }) {
  const [held, setHeld] = useState<{ owner: string; state: BellState } | null>(null);
  const clientRef = useRef<ReturnType<typeof createNotificationClient> | null>(null);

  useEffect(() => {
    if (!account) return;
    const client = createNotificationClient({
      socket: createSocket(),
      fetchList: () => api<NotificationList>('GET', '/notifications'),
      postRead: (id) => api('POST', `/notifications/${encodeURIComponent(id)}/read`),
      onChange: (state) => setHeld({ owner: account, state }),
      stillSignedIn: () =>
        api('GET', '/me').then(
          () => true,
          (e: unknown) => !(e instanceof ApiRequestError && e.status === 401),
        ),
    });
    clientRef.current = client;
    client.start();
    return () => client.stop();
  }, [account]);

  const markRead = useCallback((id: Id) => void clientRef.current?.markRead(id), []);
  const state = held && held.owner === account ? held.state : emptyBell;
  return <BellContext.Provider value={{ ...state, markRead }}>{children}</BellContext.Provider>;
}

/** Changes when a newer matching notification is known: use it to reload page data. */
export function useNotificationSignal(types?: NotificationType[], auctionId?: Id): string {
  const { items } = useContext(BellContext);
  const match = items.find(
    (item) => (!types || types.includes(item.type)) && (!auctionId || item.auctionId === auctionId),
  );
  return match?.id ?? '';
}

export function NotificationBell({ role }: { role: Role }) {
  const { items, unreadCount, announce, markRead } = useContext(BellContext);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  return (
    <div
      className="bell"
      ref={root}
      onBlur={(event) => {
        // Tabbing out of the panel closes it.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        ref={toggle}
        className="bell__toggle"
        aria-label={bellLabel(unreadCount)}
        aria-expanded={open}
        aria-controls="notification-panel"
        onClick={() => setOpen((value) => !value)}
      >
        <svg className="bell__icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
          <path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z" />
          <path d="M10 21h4" />
        </svg>
        {unreadCount > 0 && (
          <span className="bell__count" aria-hidden="true">
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>
      <p className="visually-hidden" aria-live="polite">
        {announce ? notificationText(announce) : ''}
      </p>
      <div id="notification-panel" className="bell__panel" hidden={!open}>
        <p className="bell__title">Notifications</p>
        {items.length === 0 && <p className="bell__empty">No notifications yet.</p>}
        <ul>
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={item.read ? 'bell__item' : 'bell__item bell__item--unread'}
                onClick={() => {
                  setOpen(false);
                  if (!item.read) markRead(item.id);
                  void navigate(notificationTarget(item, role));
                }}
              >
                {!item.read && <span className="bell__new">New</span>}
                <span>{notificationText(item)}</span>
                <span className="bell__time">{formatIST(item.createdAt)}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
