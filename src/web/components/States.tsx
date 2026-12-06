// Loading and not-found states (U02).
import { ButtonLink } from './Button.tsx';

export function Loading() {
  return (
    <p role="status" className="state-loading">
      Loading...
    </p>
  );
}

export function NotFound() {
  return (
    <main id="main" className="entry">
      <div className="card state-card">
        <h1>Page not found</h1>
        <p>Page not found. The link may be old or mistyped.</p>
        <ButtonLink to="/" variant="secondary">
          Go to your home page
        </ButtonLink>
      </div>
    </main>
  );
}
