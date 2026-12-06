import { describe, expect, it } from 'vitest';
import { formatINR, MAX_PAISE, paiseToDecimal, parsePaise } from '../../src/shared/money.ts';

describe('parsePaise', () => {
  it('converts rupee strings exactly', () => {
    expect(parsePaise('1')).toBe(100);
    expect(parsePaise('0.01')).toBe(1);
    expect(parsePaise('1.1')).toBe(110);
    expect(parsePaise('19.99')).toBe(1999);
    expect(parsePaise('1.15')).toBe(115); // 1.15 * 100 is 114.999... in floating point
    expect(parsePaise('100000000000.00')).toBe(MAX_PAISE);
  });

  it.each([
    '', '0', '0.00', '-1', '1.001', '1e3', '.5', '5.', ' 5', '1,000', 'NaN',
    '100000000000.01', '1'.repeat(14),
  ])('rejects %j', (input) => {
    expect(parsePaise(input)).toBeNull();
  });
});

describe('formatting', () => {
  it('formats decimals and Indian grouping', () => {
    expect(paiseToDecimal(5)).toBe('0.05');
    expect(paiseToDecimal(-150)).toBe('-1.50');
    expect(formatINR(12_500_050)).toBe('₹1,25,000.50');
  });
});
