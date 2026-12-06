// Buyer and seller live rooms (T10).
import type { RouteObject } from 'react-router';
import { BuyerRoom } from './buyer.tsx';
import { SellerRoom } from './seller.tsx';

export const liveRoutes: RouteObject[] = [
  { path: '/buyer/auctions/:auctionId/live', element: <BuyerRoom /> },
  { path: '/seller/auctions/:auctionId/live', element: <SellerRoom /> },
];
