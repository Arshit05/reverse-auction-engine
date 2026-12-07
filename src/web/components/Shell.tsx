// App shell: branded header with role nav and account, page body, footer (U01, NFR-13).
// Classes only, no style attributes or external assets (SEC-044). React escapes all output.
import { createContext, Fragment, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import type { Role } from '../../shared/types.ts';
import { api, errorCode } from '../api.ts';
import { errorMessage } from '../pages/setup/format.ts';
import { BrandMark, PRODUCT_NAME, TAGLINE } from './Brand.tsx';
import { IconChecklist, IconClock, IconEye, IconInvite, IconPodium, IconPriceDrop } from './Icons.tsx';
import { isSignedOutPage, navFor } from './nav.ts';
import { NotificationBell, NotificationsProvider } from './Notifications.tsx';
import { usePageTitle } from './pageTitle.ts';

export type ShellAccount = { email: string; role: Role };

const AccountContext = createContext<(account: ShellAccount | null) => void>(() => undefined);

/** Signed-in pages publish the current account so the header can show it; it is kept between pages. */
export function useShellAccount(account: ShellAccount | null) {
  const setAccount = useContext(AccountContext);
  const email = account?.email;
  const role = account?.role;
  useEffect(() => {
    if (email && role) setAccount({ email, role });
  }, [setAccount, email, role]);
}

function AccountArea({ account }: { account: ShellAccount }) {
  const navigate = useNavigate();
  const [error, setError] = useState('');

  async function logout() {
    try {
      await api('POST', '/logout');
      await navigate('/login', { replace: true });
    } catch (e) {
      setError(errorMessage(errorCode(e)));
    }
  }

  return (
    <>
      <nav className="site-nav" aria-label="Main">
        <ul>
          {navFor(account.role).map((item) => (
            <li key={item.to}>
              <NavLink to={item.to} end>
                {item.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className="site-account">
        <span className="site-account__email">Signed in as {account.email}</span>
        <NotificationBell role={account.role} />
        <button type="button" onClick={() => void logout()}>
          Log out
        </button>
      </div>
      {error && (
        <p role="alert" className="site-header__error">
          {error}
        </p>
      )}
    </>
  );
}

function SiteHeader({ account }: { account: ShellAccount | null }) {
  return (
    <header className="site-header">
      <div className="site-header__inner">
        <Link to="/" className="brand">
          <BrandMark />
          <span className="brand__name">{PRODUCT_NAME}</span>
        </Link>
        {account && <AccountArea account={account} />}
      </div>
    </header>
  );
}

function SiteFooter() {
  return (
    <footer className="site-footer">
      <p className="site-footer__inner">
        <span className="brand__name">{PRODUCT_NAME}</span>, {TAGLINE}
      </p>
    </footer>
  );
}

/** Layout route: every page renders inside the branded header and footer. */
export function AppShell() {
  const [account, setAccount] = useState<ShellAccount | null>(null);
  usePageTitle();
  // Kept across signed-in pages so the bell keeps one socket; forgotten on login (after logout or an
  // expired session), sign-up and invite pages.
  const { pathname } = useLocation();
  if (account && isSignedOutPage(pathname)) setAccount(null);
  return (
    <AccountContext.Provider value={setAccount}>
      <NotificationsProvider account={account?.email ?? null}>
      <div className="shell">
        <a className="skip-link" href="#main">
          Skip to main content
        </a>
        <SiteHeader account={account} />
        <div className="shell__body">
          <Outlet />
        </div>
        <SiteFooter />
      </div>
      </NotificationsProvider>
    </AccountContext.Provider>
  );
}

const WHY = [
  {
    key: 'buyers',
    title: 'For buyers',
    pill: 'You host',
    HeaderIcon: IconPriceDrop,
    items: [
      { Icon: IconPriceDrop, lead: 'Prices only go down.', text: 'Suppliers compete against each other for your business.' },
      { Icon: IconChecklist, lead: 'Your rules.', text: 'Your invited suppliers, and the lowest valid bid wins automatically.' },
      { Icon: IconClock, lead: 'Minutes, not weeks.', text: 'Set up an auction in minutes, not weeks of emails.' },
    ],
  },
  {
    key: 'sellers',
    title: 'For sellers',
    pill: 'You bid',
    HeaderIcon: IconPodium,
    items: [
      { Icon: IconInvite, lead: 'Invited buyers only.', text: 'Real opportunities, no open marketplace.' },
      { Icon: IconPodium, lead: 'Same rules for everyone.', text: 'Every bidder plays by the same rules, so the best price wins fairly.' },
      { Icon: IconEye, lead: 'Live rank.', text: 'See your own rank and the lowest price (L1) live, then bid again.' },
    ],
  },
];

/**
 * Entry pages (login, sign-up, invite), one centred column top to bottom: headline, form card,
 * and "Why Dippr" for buyers and sellers.
 */
export function EntryLayout({ children, benefits = true }: { children: ReactNode; benefits?: boolean }) {
  return (
    <main id="main" className={benefits ? 'entry entry--wide' : 'entry'}>
      <div className="entry__intro">
        <div className="entry__brand">
          <BrandMark className="brand-mark brand-mark--large" />
          <p className="entry__name">{PRODUCT_NAME}</p>
        </div>
        {benefits ? (
          <>
            <p className="entry__headline">Let suppliers compete. Win the best price.</p>
            <p className="entry__tagline">Fair, transparent reverse auctions where the lowest valid bid wins.</p>
          </>
        ) : (
          <p className="entry__tagline">{TAGLINE}</p>
        )}
      </div>
      <div className="card entry__card">{children}</div>
      {benefits && (
        <>
          <section className="entry__why" aria-labelledby="entry-why-title">
            <h2 id="entry-why-title" className="entry__section-title">
              Why {PRODUCT_NAME}
            </h2>
            <p className="entry__section-lead">One auction, two sides: here is what each gets.</p>
            <div className="entry__why-grid">
              {WHY.map((group, index) => (
                <Fragment key={group.key}>
                  {index === 1 && (
                    <span className="entry__vs" aria-hidden="true">
                      vs
                    </span>
                  )}
                  <div className={`entry__why-card entry__why-card--${group.key}`}>
                    <div className="entry__why-head">
                      <span className="entry__badge">
                        <group.HeaderIcon />
                      </span>
                      <h3>{group.title}</h3>
                      <span className="entry__pill">{group.pill}</span>
                    </div>
                    <ul>
                      {group.items.map(({ Icon, lead, text }) => (
                        <li key={lead}>
                          <span className="entry__icon">
                            <Icon />
                          </span>
                          <span>
                            <strong>{lead}</strong> {text}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </Fragment>
              ))}
            </div>
          </section>
        </>
      )}
    </main>
  );
}
