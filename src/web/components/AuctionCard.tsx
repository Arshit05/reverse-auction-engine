// One auction in a list: title, status badges, key facts, notices and an aligned action row (U02).
// Rendered as a section with an h2 so each card is a landmark-free region with a heading.
import type { ReactNode } from 'react';
import { KeyFacts, type Fact } from './KeyFacts.tsx';

export function AuctionCard(props: {
  title: ReactNode;
  badges: ReactNode;
  facts: Fact[];
  notices?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  /** 3 when the card sits under its own section heading. */
  level?: 2 | 3;
}) {
  const Heading = props.level === 3 ? 'h3' : 'h2';
  return (
    <section className="auction-card">
      <div className="auction-card__head">
        <Heading>{props.title}</Heading>
        <div className="auction-card__badges">{props.badges}</div>
      </div>
      <KeyFacts facts={props.facts} />
      {props.notices}
      {props.actions && <div className="actions">{props.actions}</div>}
      {props.children}
    </section>
  );
}
