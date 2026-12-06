// Small decorative icons for the entry pages. Inline SVG, classes only, hidden from assistive tech (SEC-044).
import type { ReactNode } from 'react';

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const IconPriceDrop = () => (
  <Icon>
    <path d="M3 5l7 7 4-4 7 7" />
    <path d="M15 16h6v-6" />
  </Icon>
);

export const IconChecklist = () => (
  <Icon>
    <path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.500-7-10V6z" />
    <path d="M9 12l2 2 4-4" />
  </Icon>
);

export const IconClock = () => (
  <Icon>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </Icon>
);

export const IconInvite = () => (
  <Icon>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M3 7l9 6 9-6" />
  </Icon>
);

export const IconPodium = () => (
  <Icon>
    <path d="M3 20h18" />
    <rect x="9" y="8" width="6" height="12" />
    <rect x="3" y="13" width="6" height="7" />
    <rect x="15" y="16" width="6" height="4" />
  </Icon>
);

export const IconEye = () => (
  <Icon>
    <path d="M2 12s3.500-7 10-7 10 7 10 7-3.500 7-10 7S2 12 2 12z" />
    <circle cx="12" cy="12" r="3" />
  </Icon>
);
