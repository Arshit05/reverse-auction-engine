// Outcome banner for the result pages (U08): colour plus words, never colour alone (NFR-13).
import type { ReactNode } from 'react';

export type OutcomeTone = 'success' | 'warning' | 'danger';

const marks: Record<OutcomeTone, string> = {
  success: '✓',
  warning: '!',
  danger: '×',
};

/** The mark is decorative (aria-hidden); the headline and detail text state the outcome. */
export function Outcome({
  tone,
  label,
  headline,
  children,
}: {
  tone: OutcomeTone;
  label: string;
  headline: string;
  children?: ReactNode;
}) {
  return (
    <div role="status" className={`outcome outcome--${tone}`}>
      <span className="outcome__mark" aria-hidden="true">
        {marks[tone]}
      </span>
      <div className="outcome__body">
        <p className="outcome__label">{label}</p>
        <p className="outcome__headline">{headline}</p>
        {children && <div className="outcome__detail">{children}</div>}
      </div>
    </div>
  );
}
