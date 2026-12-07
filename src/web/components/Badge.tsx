// Status badges: colour plus text, never colour alone (NFR-13). Tones map to tokens in styles.css.
import type { ReactNode } from 'react';
import type { ApprovalStatus, AuctionState, SellerAuctionState } from '../../shared/types.ts';

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={tone === 'neutral' ? 'badge' : `badge badge--${tone}`}>{children}</span>;
}

const stateTones = new Map<AuctionState | SellerAuctionState, Tone>([
  ['draft', 'neutral'],
  ['scheduled', 'info'],
  ['live', 'success'],
  ['waiting', 'warning'],
  ['closed', 'neutral'],
  ['awarded', 'success'],
  ['cancelled', 'danger'],
  ['no_bids', 'danger'],
  ['reserve_not_met', 'danger'],
  ['closed_no_winner', 'danger'],
]);

export function stateTone(state: AuctionState | SellerAuctionState): Tone {
  return stateTones.get(state) ?? 'neutral';
}

const approvalTones: Record<ApprovalStatus, Tone> = { pending: 'warning', approved: 'success', rejected: 'danger' };

export function approvalTone(status: ApprovalStatus): Tone {
  return approvalTones[status];
}
