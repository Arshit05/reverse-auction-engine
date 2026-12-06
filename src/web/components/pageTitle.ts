// Distinct document title per page (WCAG 2.4.2). Fixed text chosen from the path, never from server data.
import { useEffect } from 'react';
import { useLocation } from 'react-router';

const SUFFIX = 'Dippr';

const TITLES: Array<[RegExp, string]> = [
  [/^\/login$/, 'Log in'],
  [/^\/signup$/, 'Create account'],
  [/^\/invite\/[^/]+$/, 'Invitation'],
  [/^\/buyer$/, 'My auctions'],
  [/^\/buyer\/auctions\/new$/, 'Create auction'],
  [/^\/seller$/, 'My auctions'],
  [/^\/seller\/profile\/[^/]+$/, 'Company details'],
  [/^\/(buyer|seller)\/auctions\/[^/]+\/live$/, 'Live auction'],
  [/^\/(buyer|seller)\/auctions\/[^/]+\/result$/, 'Auction result'],
];

export function titleForPath(pathname: string): string {
  const hit = TITLES.find(([pattern]) => pattern.test(pathname));
  return hit ? `${hit[1]} - ${SUFFIX}` : SUFFIX;
}

export function usePageTitle() {
  const { pathname } = useLocation();
  useEffect(() => {
    document.title = titleForPath(pathname);
  }, [pathname]);
}
