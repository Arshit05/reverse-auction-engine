// Card surface (U02). Plain wrapper; the section element is kept for list cards so each has a heading.
import type { ReactNode } from 'react';

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `card ${className}` : 'card'}>{children}</div>;
}
