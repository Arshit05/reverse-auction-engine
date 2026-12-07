// Role-based navigation for the branded header (U01). Links only; the server still checks every request (SEC-010).
import type { Role } from '../../shared/types.ts';

export type NavItem = { to: string; label: string };

export function navFor(role: Role): NavItem[] {
  if (role === 'buyer') {
    return [
      { to: '/buyer', label: 'My auctions' },
    ];
  }
  return [{ to: '/seller', label: 'My auctions' }];
}

/** Pages for someone who is not signed in: the header account (and the bell) is forgotten there. */
export function isSignedOutPage(pathname: string): boolean {
  return /^\/(login|signup|invite)(\/|$)/i.test(pathname);
}
