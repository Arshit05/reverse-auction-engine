// Contracts shared by server, web and tests. All money is integer paise; all times are ISO 8601 UTC.
import type { Pool } from 'pg';
import type { Paise } from './money.ts';
import type { JoinAuctionInput, PlaceBidInput } from './schemas.ts';

export type Id = string;
export type IsoTime = string;
export type Role = 'buyer' | 'seller';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';
export type AuctionState =
  | 'draft' | 'scheduled' | 'live' | 'waiting' | 'closed' | 'cancelled'
  | 'awarded' | 'no_bids' | 'reserve_not_met';
/** Rev 9 (FR-73): Private by invite only; Listed also open to join requests. Fixed after publish. */
export type Visibility = 'private' | 'listed';
/** FR-60/FR-61: what a seller may see. No Bids and Reserve Price Not Met both become closed_no_winner. */
export type SellerAuctionState = Exclude<AuctionState, 'no_bids' | 'reserve_not_met'> | 'closed_no_winner';
export type AwardKind = 'auto' | 'override';

export type ErrorCode =
  | 'invalid_input' | 'unauthenticated' | 'forbidden' | 'not_found' | 'conflict'
  | 'invalid_credentials' | 'email_taken' | 'already_signed_in' | 'buyer_cannot_accept' | 'invalid_invite' | 'rate_limited' | 'payload_too_large'
  | 'invite_cap' | 'draft_cap'
  // Rev 9 (ARCH 16.6): Listed publish, business name, join requests and decisions. All 409.
  | 'display_name_required' | 'display_name_taken' | 'listed_cap'
  | 'requests_closed' | 'already_requested' | 'already_invited' | 'requests_full'
  | 'already_decided' | 'decision_closed'
  | 'service_unavailable' | 'internal_error';
export interface ApiError {
  error: ErrorCode;
  fields?: Record<string, string>;
  /** Human-readable text, sent only for the abuse caps (SEC-089). */
  message?: string;
}

// ---------- Bid path ----------
export type BidRejectReason =
  | 'invalid_input' | 'rate_limited' | 'service_unavailable'
  | 'not_invited' | 'not_approved' | 'rules_not_accepted'
  | 'not_started' | 'ended' | 'cancelled'
  | 'above_ceiling' | 'own_step' | 'equals_l1' | 'l1_step' | 'needs_confirmation'
  | 'request_id_reused';

export type BidOutcome =
  | { accepted: true; seq: number; serverTime: IsoTime; amountPaise: Paise }
  | { accepted: false; reason: BidRejectReason; serverTime: IsoTime; nextValidPaise: Paise | null };

// ---------- HTTP responses ----------
/** `displayName` only from GET /me for buyers (rev 9, FR-74): the business name shown to sellers. */
export interface Me { id: Id; email: string; role: Role; displayName?: string | null }
export interface InviteInfo { buyerName: string; product: string; qty: number; unit: string; startAt: IsoTime; expiresAt: IsoTime; buyerSelfRegistered: boolean }
/** T24: the seller's own most recent company details, for pre-filling a new invite (SEC-086d). */
export interface LatestProfile { profile: { companyName: string; gstin: string; contactName: string; contactPhone: string } | null }
export interface InviteLink { id: Id; label: string | null; url: string; expiresAt: IsoTime } // url returned once (SEC-008)
// T17: the buyer's invite list. Never holds a link or token: only the hash is stored.
export type InviteStatus = 'unused' | 'registered' | 'expired' | 'revoked';
export interface InviteListItem {
  id: Id;
  label: string | null;
  status: InviteStatus;
  createdAt: IsoTime;
  expiresAt: IsoTime;
  usedAt: IsoTime | null;
  revokedAt: IsoTime | null;
}
export interface InviteList { invites: InviteListItem[] }

export interface AuctionTermsBase {
  id: Id;
  product: string;
  qty: number;
  unit: string;
  deliveryTerms: string;
  startAt: IsoTime;
  endAt: IsoTime;
}
export interface AuctionTerms extends AuctionTermsBase { state: AuctionState }
export interface SellerAuctionTerms extends AuctionTermsBase { state: SellerAuctionState }
/** invitedCount = registeredCount + unusedCount (publish rule, AR-14); revoked and expired links never count. */
export interface BuyerAuctionItem extends AuctionTerms {
  /** Rev 9 (FR-73). */
  visibility: Visibility;
  /** Join requests awaiting this buyer's decision (rev 9). Buyer list only. */
  openRequestCount: number;
  invitedCount: number;
  registeredCount: number;
  unusedCount: number;
  approvedCount: number;
  /** Joined sellers still awaiting approval (pending only). Buyer list only. */
  pendingCount: number;
}
export interface SellerHomeItem extends SellerAuctionTerms { approvalStatus: ApprovalStatus; buyerId: Id }
export type AuctionList =
  | { view: 'buyer'; auctions: BuyerAuctionItem[] }
  | { view: 'seller'; auctions: SellerHomeItem[] };

// ---------- Rev 9: listings and join requests (ARCH 16.6, 16.8) ----------
/** What a Listed auction means for the calling seller only (SEC-095). */
export type ListingMyStatus = 'none' | 'invited' | 'requested' | 'approved' | 'not_approved';
/** GET /api/listings item: exactly these keys (SEC-095 allow-list). */
export interface ListingItem {
  auctionId: Id;
  buyerName: string;
  product: string;
  qty: number;
  unit: string;
  startAt: IsoTime;
  durationMin: number;
  requestsCloseAt: IsoTime;
  myStatus: ListingMyStatus;
}
export interface ListingList { listings: ListingItem[] }

export type JoinRequestStatus = 'requested' | 'approved' | 'rejected' | 'lapsed';
export interface JoinRequestProfile { companyName: string; gstin: string; contactName: string; contactPhone: string }
/** GET /api/auctions/:id/requests (owner only), oldest first. No seller email. */
export interface BuyerJoinRequest {
  id: Id;
  status: JoinRequestStatus;
  createdAt: IsoTime;
  decidedAt: IsoTime | null;
  rejectReason: string | null;
  /** The seller also holds an accepted invite link to this auction. */
  alreadyInvited: boolean;
  /** Information only; grants nothing. Null when the seller has no pair with this buyer. */
  pairStatus: ApprovalStatus | null;
  profile: JoinRequestProfile;
}
export interface BuyerJoinRequestList { requests: BuyerJoinRequest[] }

/** GET /api/join-requests: the seller's own requests. Lapsed shows as not_approved with no reason. */
export interface SellerJoinRequest {
  auctionId: Id;
  buyerName: string;
  product: string;
  qty: number;
  unit: string;
  startAt: IsoTime;
  durationMin: number;
  status: 'requested' | 'approved' | 'not_approved';
  rejectReason: string | null;
  auctionStatus: 'open' | 'waiting_new_time' | 'started' | 'cancelled';
}
export interface SellerJoinRequestList { requests: SellerJoinRequest[] }

// ---------- Snapshots (allow-listed per recipient, SEC-030) ----------
export interface FeedEntry { amountPaise: Paise; at: IsoTime }

interface SnapshotBase extends AuctionTermsBase {
  seq: number;
  serverTime: IsoTime;
  extCount: number;
  cancelReason: string | null;
}

/** Pending or rejected sellers: no price, rank or feed fields (SEC-013). */
export interface SellerRestrictedSnapshot extends SnapshotBase {
  view: 'seller_restricted';
  state: SellerAuctionState;
  approvalStatus: 'pending' | 'rejected';
  rejectReason: string | null;
  buyerId: Id;
}

export interface SellerSnapshot extends SnapshotBase {
  view: 'seller';
  state: SellerAuctionState;
  approvalStatus: 'approved';
  buyerId: Id;
  rulesAccepted: boolean;
  tcVersion: string;
  ceilingPaise: Paise;
  stepPaise: Paise;
  ownBestPaise: Paise | null;
  ownRank: number | null;
  l1Paise: Paise | null;
  gapPaise: Paise | null;
  nextValidPaise: Paise | null;
  feed: FeedEntry[]; // last 20, newest first
}

export interface BuyerSellerRow {
  invitationId: Id;
  sellerId: Id | null; // null until the invite is accepted
  companyName: string | null;
  gstin: string | null;
  contactName: string | null;
  contactPhone: string | null;
  email: string | null;
  status: ApprovalStatus | 'invited';
  /** Rev 9: approved through a join request for this auction ("Approved (request)"). Buyer view only. */
  viaRequest: boolean;
  bestPaise: Paise | null;
  rank: number | null;
}

export interface BuyerSnapshot extends SnapshotBase {
  view: 'buyer';
  state: AuctionState;
  ceilingPaise: Paise;
  reservePaise: Paise | null;
  stepPaise: Paise;
  l1Paise: Paise | null;
  savingsPaise: Paise | null; // per unit, versus ceiling
  approvedCount: number;
  sellers: BuyerSellerRow[];
}

export type Snapshot = BuyerSnapshot | SellerSnapshot | SellerRestrictedSnapshot;

// ---------- Results ----------
export interface AwardView {
  sellerId: Id;
  companyName: string;
  amountPaise: Paise;
  kind: AwardKind;
  reason: string | null;
  createdAt: IsoTime;
}

export interface BuyerResult {
  auction: AuctionTerms;
  award: AwardView | null;
  originalAward: AwardView | null;
  savingsPaise: Paise | null;
  overrideDeadline: IsoTime | null;
  overridden: boolean;
  candidates: { sellerId: Id; companyName: string; bestPaise: Paise; rank: number }[];
}

/** Never carries other identities, prices, reserve or override reason (SEC-031). */
export interface SellerResult {
  auction: SellerAuctionTerms;
  outcome: 'won' | 'not_won' | 'no_winner' | 'cancelled';
  rank: number | null;
  bidPlaced: boolean;
  changeableUntil: IsoTime | null;
  changedAt: IsoTime | null;
  wonBySelection: boolean;
  cancelReason: string | null;
}

// ---------- Notifications (rev 9, FR-79, ARCH 16.7) ----------
export type NotificationType =
  | 'join_request_received' | 'join_request_approved' | 'join_request_rejected' | 'join_request_lapsed'
  | 'auction_waiting' | 'auction_rescheduled' | 'auction_cancelled';
/** SEC-102: the only params ever stored or sent. Display text is composed client-side. */
export interface NotificationParams { product?: string; startAt?: IsoTime }
/** SEC-102 allow-list: exactly these keys, over REST and socket. */
export interface NotificationItem {
  id: Id;
  type: NotificationType;
  auctionId: Id;
  params: NotificationParams;
  createdAt: IsoTime;
  read: boolean;
}
/** GET /api/notifications: newest first, own rows only (SEC-101). */
export interface NotificationList { items: NotificationItem[]; unreadCount: number }
/** A committed notification and its recipient, handed to the push layer (never sent as is). */
export interface UserNotification { userId: Id; item: NotificationItem }

// ---------- Socket.IO ----------
export interface AuctionUpdate { seq: number; serverTime: IsoTime; snapshot: Snapshot }
export type JoinAck = { ok: true; update: AuctionUpdate } | { ok: false; error: ErrorCode };

export interface ClientToServerEvents {
  join_auction: (payload: JoinAuctionInput, ack: (result: JoinAck) => void) => void;
  place_bid: (payload: PlaceBidInput, ack: (outcome: BidOutcome) => void) => void;
}
export interface ServerToClientEvents {
  'auction:update': (update: AuctionUpdate) => void;
  'notification:new': (item: NotificationItem) => void;
  'notification:read': (payload: { id: Id }) => void;
}

// ---------- Pure rules, implemented in src/shared/rules.ts (T03) ----------
export interface PriceContext {
  ceilingPaise: Paise;
  stepPaise: Paise;
  ownBestPaise: Paise | null;
  l1Paise: Paise | null;
}
export interface Standing { sellerId: Id; bestPaise: Paise; bestSeq: number }
export type OverrideDenial =
  | 'not_awarded' | 'already_overridden' | 'window_closed' | 'reason_too_short'
  | 'same_winner' | 'not_approved' | 'no_bid' | 'above_reserve';

export interface Rules {
  validateBid(
    input: PriceContext & { amountPaise: Paise; confirmedUnusual: boolean },
  ): BidRejectReason | null;
  nextValidBid(context: PriceContext): Paise | null;
  isUnusualBid(amountPaise: Paise, l1Paise: Paise | null): boolean;
  rankStandings(standings: readonly Standing[]): (Standing & { rank: number })[];
  applyExtension(input: { now: Date; endAt: Date; extCount: number; l1Changed: boolean }): {
    endAt: Date;
    extCount: number;
  };
  resolveEndState(input: {
    bestPaise: Paise | null;
    reservePaise: Paise | null;
  }): 'no_bids' | 'reserve_not_met' | 'awarded';
  checkOverride(input: {
    state: AuctionState;
    overridden: boolean;
    now: Date;
    deadline: Date;
    reason: string;
    currentWinnerId: Id;
    targetId: Id;
    targetApproved: boolean;
    targetBestPaise: Paise | null;
    reservePaise: Paise | null;
  }): OverrideDenial | null;
}

// ---------- Engine, implemented in src/server/engine/ ----------
export interface EngineDeps {
  pool: Pool;
  /** Called only after a successful commit; never throws into the caller. */
  onCommit: (auctionId: Id) => void;
  /** Pushes committed notifications (ARCH 16.7). Called only after commit; never throws. */
  notify?: (rows: UserNotification[]) => void;
}
export interface Actor { userId: Id; ip: string }
export type EngineResult<E extends string = ErrorCode> = { ok: true } | { ok: false; error: E };

// engine/bid.ts (T06)
export type PlaceBid = (
  deps: EngineDeps,
  actor: Actor,
  bid: { auctionId: Id; amountPaise: Paise; requestId: Id; confirmedUnusual: boolean },
) => Promise<BidOutcome>;
// engine/cancel.ts (T07)
export type CancelAuction = (
  deps: EngineDeps, actor: Actor, auctionId: Id, reason: string,
) => Promise<EngineResult>;
// engine/close.ts (T07). Both re-check under the row lock and do nothing if not due.
/** What startIfDue did: null when not due (nothing changed). */
export type StartOutcome = { state: 'live' | 'waiting'; approvedCount: number | null } | null;
export type StartIfDue = (deps: EngineDeps, auctionId: Id) => Promise<StartOutcome>;
export type CloseIfDue = (deps: EngineDeps, auctionId: Id) => Promise<void>;
// engine/override.ts (T11)
export type OverrideAward = (
  deps: EngineDeps, actor: Actor, auctionId: Id, input: { sellerId: Id; reason: string },
) => Promise<EngineResult<ErrorCode | OverrideDenial>>;
// engine/snapshot.ts (T08). null means no access.
export type GetSnapshot = (pool: Pool, user: Me, auctionId: Id) => Promise<Snapshot | null>;

/** GET /api/auctions/:id/terms: the rules and T&C a seller accepts (FR-30). */
export interface TermsDocument {
  version: string;
  notice: string;
  rules: string[];
  terms: string[];
}
