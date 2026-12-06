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
}) {
  return (
    <section className="auction-card">
      <div className="auction-card__head">
        <h2>{props.title}</h2>
        <div className="auction-card__badges">{props.badges}</div>
      </div>
      <KeyFacts facts={props.facts} />
      {props.notices}
      {props.actions && <div className="actions">{props.actions}</div>}
      {props.children}
    </section>
  );
}
