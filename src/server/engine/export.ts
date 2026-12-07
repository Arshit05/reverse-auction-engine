// T11: bid history CSV for the owning buyer (FR-40, SEC-045). One row per audit event of the
// exported types, in audit order, so the rows match the audit log one to one.
import type pg from 'pg';
import { paiseToDecimal } from '../../shared/money.ts';
import type { Id } from '../../shared/types.ts';
import { detailSql } from '../api/setup-db.ts';

export const EXPORT_TYPES = [
  'bid_accepted', 'auction_extended', 'auction_cancelled', 'auction_closed', 'award_auto', 'award_override',
] as const;

export const CSV_HEADER = [
  'event_id', 'time_utc', 'event', 'seller_company', 'seller_gstin', 'amount_inr',
  'previous_seller_company', 'previous_amount_inr', 'reason', 'detail',
] as const;

/**
 * SEC-045: a cell starting with = + - @ tab or CR is prefixed with ' so spreadsheets never run it
 * as a formula; then RFC 4180 quoting (every cell quoted, inner quotes doubled).
 */
export function csvCell(value: string | number | null | undefined): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function csvLine(cells: readonly (string | number | null | undefined)[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}

export interface ExportRow {
  id: string; // bigserial
  type: string;
  created_at: Date;
  data: Record<string, unknown>;
  seller_company: string | null;
  seller_gstin: string | null;
  previous_company: string | null;
}

const amount = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? paiseToDecimal(value) : null;
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function detail(row: ExportRow): string | null {
  const d = row.data;
  switch (row.type) {
    case 'auction_extended': return `extension ${String(d.extCount)}, new end ${text(d.endAt) ?? ''}`;
    case 'auction_cancelled': return `previous state ${text(d.previousState) ?? ''}, bids ${String(d.bidCount)}`;
    case 'auction_closed': return `end state ${text(d.endState) ?? ''}, bids ${String(d.bidCount)}`;
    case 'award_auto': return `automatic award, T&C ${text(d.tcVersion) ?? ''}`;
    case 'award_override': return `buyer override, T&C ${text(d.tcVersion) ?? ''}`;
    default: return null;
  }
}

/** Maps one audit row to CSV cells. Allow-listed fields only; no ids, IPs or emails. */
export function exportCells(row: ExportRow): (string | null)[] {
  const d = row.data;
  return [
    row.id,
    row.created_at.toISOString(),
    row.type,
    row.seller_company,
    row.seller_gstin,
    amount(d.amountPaise),
    row.previous_company,
    amount(d.originalAmountPaise),
    text(d.reason),
    detail(row),
  ];
}

export function toCsv(rows: readonly ExportRow[]): string {
  return csvLine(CSV_HEADER) + rows.map((r) => csvLine(exportCells(r))).join('');
}

/**
 * Joins for the company details of the seller in `key` of this auction, aliases suffixed `n`.
 * `detailSql` picks the approved request's details or the pair profile's (ARCH 16.4a).
 */
const sellerJoins = (key: 'sellerId' | 'originalSellerId', n: '_s' | '_o') => `
       LEFT JOIN invitations i${n} ON i${n}.auction_id = e.auction_id AND i${n}.seller_id::text = e.data->>'${key}'
       LEFT JOIN seller_profiles p${n} ON p${n}.buyer_id = a.buyer_id AND p${n}.seller_id::text = e.data->>'${key}'
       LEFT JOIN join_requests r${n} ON r${n}.auction_id = e.auction_id AND r${n}.status = 'approved'
         AND r${n}.seller_id::text = e.data->>'${key}'`;

/** Audit rows for one auction. The caller has checked buyer ownership (SEC-045, FR-40). */
export async function loadExportRows(db: Pick<pg.ClientBase, 'query'>, auctionId: Id): Promise<ExportRow[]> {
  const r = await db.query<ExportRow>(
    `SELECT e.id, e.type, e.created_at, e.data,
            ${detailSql('company_name', '_s')} AS seller_company, ${detailSql('gstin', '_s')} AS seller_gstin,
            ${detailSql('company_name', '_o')} AS previous_company
       FROM audit_events e
       JOIN auctions a ON a.id = e.auction_id${sellerJoins('sellerId', '_s')}${sellerJoins('originalSellerId', '_o')}
      WHERE e.auction_id = $1 AND e.type = ANY($2::text[])
      ORDER BY e.id`,
    [auctionId, [...EXPORT_TYPES]],
  );
  return r.rows;
}
