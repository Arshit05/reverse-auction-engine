// Money is integer paise. Parsing and formatting never go through floating point rupees.
export type Paise = number;

export const MIN_PAISE = 1;
export const MAX_PAISE = 10 ** 13; // safe integer, also when multiplied by 10 (AR-6)

// Linear: the optional group starts with a literal dot, so there is no backtracking blow-up.
// eslint-disable-next-line security/detect-unsafe-regex
const MONEY_PATTERN = /^(\d{1,12})(?:\.(\d{1,2}))?$/;

/** Parses a rupee string such as "1250.5" into paise; null if malformed or out of range (SEC-040). */
export function parsePaise(input: string): Paise | null {
  const match = MONEY_PATTERN.exec(input);
  if (!match) return null;
  // Concatenating the digits yields the paise value directly, with no arithmetic on fractions.
  const paise = Number(`${match[1]}${(match[2] ?? '').padEnd(2, '0')}`);
  return paise >= MIN_PAISE && paise <= MAX_PAISE ? paise : null;
}

/** Plain decimal rupees ("1250.50"), for CSV and input prefill. */
export function paiseToDecimal(paise: Paise | bigint): string {
  const value = BigInt(paise);
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

/** Display form with Indian digit grouping (NFR-10). */
export function formatINR(paise: Paise | bigint): string {
  const [rupees = '0', fraction = '00'] = paiseToDecimal(paise).split('.');
  const sign = rupees.startsWith('-') ? '-' : '';
  const grouped = new Intl.NumberFormat('en-IN').format(BigInt(rupees.replace('-', '')));
  return `${sign}₹${grouped}.${fraction}`;
}
