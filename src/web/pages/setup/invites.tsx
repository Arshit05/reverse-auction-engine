// T17 (UX-03, FR-04): buyer invite links with a label, a status list, revoke and replace.
// A link is shown only when it is created (the server keeps only its hash, SEC-008), so every link
// created on this visit stays on screen until the page is left.
import { useState } from 'react';
import { INVITE_LABEL_MAX } from '../../../shared/schemas.ts';
import type { InviteLink, InviteList, InviteListItem } from '../../../shared/types.ts';
import { api } from '../../api.ts';
import { formatIST } from './format.ts';
import { checkInviteLabel, inviteActions, inviteCountsText, inviteLabelText, inviteStatusLabel } from './invite-format.ts';
import { caughtMessage, FormError, useLoad } from './ui.tsx';

interface Props {
  auctionId: string;
  open: boolean; // new links only while draft, scheduled or live
  registeredCount: number;
  unusedCount: number;
  onChange: () => Promise<void>; // refreshes the auction card counts
}

export function InvitePanel({ auctionId, open, registeredCount, unusedCount, onChange }: Props) {
  const base = `/auctions/${encodeURIComponent(auctionId)}/invites`;
  // Fetched when the panel is first opened: one hidden list per auction card on every page load would use up
  // the buyer's API calls (SEC-046). Until then the summary shows the counts from the auction list.
  const [opened, setOpened] = useState(false);
  const list = useLoad<InviteList>(base, opened);
  const [links, setLinks] = useState<InviteLink[]>([]);
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(caughtMessage(e));
    } finally {
      await Promise.all([list.reload(), onChange()]);
      setBusy(false);
    }
  }

  function create(replaces?: string) {
    const checked = checkInviteLabel(replaces ? '' : label);
    if (checked.error) return setError(checked.error);
    void run(async () => {
      const body = { ...(checked.label ? { label: checked.label } : {}), ...(replaces ? { replaces } : {}) };
      const link = await api<InviteLink>('POST', base, body);
      setLinks((shown) => [link, ...shown]);
      if (!replaces) setLabel('');
    });
  }

  function revoke(invite: InviteListItem) {
    if (!window.confirm(`Revoke the invite link "${inviteLabelText(invite.label)}"? It will stop working.`)) return;
    void run(async () => {
      await api('POST', `${base}/${encodeURIComponent(invite.id)}/revoke`);
    });
  }

  // The summary follows the same data as the table below, so it can never lag behind the rows.
  const rows = list.data?.invites;
  const registered = rows ? rows.filter((i) => i.status === 'registered').length : registeredCount;
  const unused = rows ? rows.filter((i) => i.status === 'unused').length : unusedCount;
  const labelId = `invite-label-${auctionId}`;
  return (
    <details onToggle={(event) => event.currentTarget.open && setOpened(true)}>
      <summary>Invite links: {inviteCountsText(registered, unused)}</summary>
      {open && (
        <div className="field">
          <label htmlFor={labelId}>Label for the next link (optional, for example the supplier name)</label>
          <input id={labelId} value={label} maxLength={INVITE_LABEL_MAX} onChange={(e) => setLabel(e.target.value)} />
          <button type="button" disabled={busy} onClick={() => create()}>
            New invite link
          </button>
        </div>
      )}
      {links.length > 0 && <NewLinks links={links} auctionId={auctionId} />}
      <FormError message={error || list.error} />
      {list.data && list.data.invites.length === 0 && <p>No invite links yet.</p>}
      {list.data && list.data.invites.length > 0 && (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Invite links table, scroll sideways for more">
        <table>
          <caption>All invite links for this auction</caption>
          <thead>
            <tr>
              <th scope="col">Label</th>
              <th scope="col">Status</th>
              <th scope="col">Created</th>
              <th scope="col">Expires</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.invites.map((invite) => {
              const can = inviteActions(invite);
              return (
                <tr key={invite.id}>
                  <td>{inviteLabelText(invite.label)}</td>
                  <td>{inviteStatusLabel(invite.status)}</td>
                  <td>{formatIST(invite.createdAt)}</td>
                  <td>{invite.status === 'unused' || invite.status === 'expired' ? formatIST(invite.expiresAt) : ''}</td>
                  <td>
                    {open && can.replace && (
                      <button type="button" disabled={busy} onClick={() => create(invite.id)}>
                        Replace link
                      </button>
                    )}{' '}
                    {can.revoke && (
                      <button type="button" disabled={busy} onClick={() => revoke(invite)}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      )}
      <p>
        A link is shown only once, when you create it. If a link was lost, use Replace link: the old link stops
        working and a new one is shown.
      </p>
    </details>
  );
}

function NewLinks({ links, auctionId }: { links: InviteLink[]; auctionId: string }) {
  const [copied, setCopied] = useState('');

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied('Link copied.');
    } catch {
      setCopied('Could not copy. Select the link and copy it.');
    }
  }

  return (
    <div>
      <p>New links. Copy each one now: it cannot be shown again after you leave this page.</p>
      {links.map((link) => {
        const id = `link-${auctionId}-${link.id}`;
        return (
          <div className="field" key={link.id}>
            <label htmlFor={id}>
              {inviteLabelText(link.label)}: for one seller, expires {formatIST(link.expiresAt)}
            </label>
            <input id={id} readOnly value={link.url} onFocus={(e) => e.target.select()} />
            <button type="button" onClick={() => void copy(link.url)}>
              Copy link
            </button>
          </div>
        );
      })}
      <span role="status">{copied}</span>
    </div>
  );
}
