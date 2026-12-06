// Rules summary and PLACEHOLDER terms (FR-25, FR-30). The text comes from the server, never from this bundle.
import { useEffect, useState } from 'react';
import type { TermsDocument } from '../../../shared/types.ts';
import { api } from '../../api.ts';

/** The terms for one auction: null while loading, 'error' if they cannot be fetched. */
export function useTerms(auctionId: string): TermsDocument | 'error' | null {
  const [terms, setTerms] = useState<TermsDocument | 'error' | null>(null);
  useEffect(() => {
    let current = true;
    api<TermsDocument>('GET', `/auctions/${encodeURIComponent(auctionId)}/terms`).then(
      (doc) => current && setTerms(doc),
      () => current && setTerms('error'),
    );
    return () => {
      current = false;
    };
  }, [auctionId]);
  return terms;
}

export function RulesAndTerms({ doc }: { doc: TermsDocument }) {
  return (
    <>
      <h3>Auction rules</h3>
      <ul>
        {doc.rules.map((rule) => (
          <li key={rule}>{rule}</li>
        ))}
      </ul>
      <h3>Terms and conditions ({doc.version})</h3>
      <p>
        <strong>{doc.notice}</strong>
      </p>
      <ol>
        {doc.terms.map((term) => (
          <li key={term}>{term}</li>
        ))}
      </ol>
    </>
  );
}
