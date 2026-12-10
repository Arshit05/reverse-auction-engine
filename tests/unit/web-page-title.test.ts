/// <reference lib="dom" />
import { describe, expect, it } from 'vitest';
import { titleForPath } from '../../src/web/components/pageTitle.ts';

describe('titleForPath (U09-6)', () => {
  it('gives distinct titles per page', () => {
    expect(titleForPath('/login')).toBe('Log in - Dippr');
    expect(titleForPath('/buyer')).toBe('My auctions - Dippr');
    expect(titleForPath('/seller/auctions/abc/live')).toBe('Live auction - Dippr');
    expect(titleForPath('/buyer/auctions/abc/result')).toBe('Auction result - Dippr');
  });
  it('falls back to the product name', () => {
    expect(titleForPath('/nope')).toBe('Dippr');
  });
});
