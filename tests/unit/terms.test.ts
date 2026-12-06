import { describe, expect, it } from 'vitest';
import { CURRENT_TC_VERSION, termsDocument, termsHash } from '../../src/server/terms.ts';

// One entry per published version. If this fails after a text change, do NOT update the hash:
// add a new version and its hash, and leave the old entries as they are.
const PINNED = [['v0-placeholder', 'f37b9164bbfdc23522c9f55b07ec8d285c1244435d138f85b15cca5a6b4df4a3']] as const;

describe('terms (FR-30)', () => {
  it.each(PINNED)('keeps the text of %s unchanged', (version, hash) => {
    expect(termsHash(termsDocument(version)!)).toBe(hash);
  });

  it('pins the current version and labels it a placeholder', () => {
    expect(PINNED.map(([version]) => version)).toContain(CURRENT_TC_VERSION);
    expect(termsDocument(CURRENT_TC_VERSION)!.notice).toBe('PLACEHOLDER, NOT LEGAL ADVICE');
    expect(termsDocument('v9')).toBeNull();
  });
});
