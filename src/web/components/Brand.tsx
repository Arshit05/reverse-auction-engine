// Dippr brand mark and wordmark (U01, NFR-13). Inline SVG with classes only: no images, no style attributes (SEC-044).

export const PRODUCT_NAME = 'Dippr';
export const TAGLINE = 'the lowest bid wins';

/** A price curve dipping down to the winning bid, drawn as a dot. Decorative. */
export function BrandMark({ className = 'brand-mark' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <path className="brand-mark__curve" d="M3 4.5c4.5 0 6 4.5 8 8.5s3.5 5.5 6 5.5" fill="none" strokeWidth="2.5" strokeLinecap="round" />
      <circle className="brand-mark__dot" cx="19.5" cy="18.5" r="3" />
    </svg>
  );
}
