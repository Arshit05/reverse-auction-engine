// Role-based navigation for the branded header (U01). Links only; the server still checks every request (SEC-010).
import type { Role } from '../../shared/types.ts';

export type NavItem = { to: string; label: string };

export function navFor(role: Role): NavItem[] {
  if (role === 'buyer') {
    return [
      { to: '/buyer', label: 'My auctions' },
      { to: '/buyer/auctions/new', label: 'New auction' },
    ];
  }
  return [{ to: '/seller', label: 'My auctions' }];
}
