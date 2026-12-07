import { Notice } from '../../components/Notice.tsx';

// Placeholder legal notices shown at sign-up and on invite pages. Legal review is needed before real use.

/** DPDP notice placeholder (SECURITY.md, privacy). Needs legal review before real use. */
export function PrivacyNotice() {
  return (
    <Notice className="notice--legal">
      <h2>Privacy notice (PLACEHOLDER, NOT LEGAL ADVICE)</h2>
      <p>
        We collect your company name, GSTIN, contact person name, phone and email only so that you can take part in
        auctions and the buyer can verify you. The inviting buyer can see these details. The operator of this service
        can access the database. Records are kept for 3 years.
      </p>
      <p>
        Listed auctions: every registered seller can see the buyer's business name and a short summary of the auction.
        If you send a join request, your company name, GSTIN, contact person name and phone are shared with that
        buyer, who is not verified by Dippr.
      </p>
      <p>Grievance contact: [to be added before real use].</p>
    </Notice>
  );
}

/** Terms placeholder shown at sign-up. */
export function TermsNotice() {
  return (
    <Notice className="notice--legal">
      <h2>Terms of use (PLACEHOLDER, NOT LEGAL ADVICE)</h2>
      <p>
        This service runs reverse auctions between buyers and invited sellers. Accounts are not checked by the
        operator. Bids you place are binding offers to the buyer. Do not share your password. The full terms will be
        added before real use.
      </p>
    </Notice>
  );
}
