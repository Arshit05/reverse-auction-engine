// Tidy label/value grid for key facts such as quantity and window (U02).
import type { ReactNode } from 'react';

export type Fact = { label: string; value: ReactNode; note?: string };

export function KeyFacts({ facts }: { facts: Fact[] }) {
  return (
    <dl className="key-facts">
      {facts.map((fact) => (
        <div className="key-facts__item" key={fact.label}>
          <dt>{fact.label}</dt>
          <dd>
            {fact.value}
            {fact.note && <span className="hint key-facts__note">{fact.note}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}
