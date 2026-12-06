// Buyer and seller result pages (T12).
import type { RouteObject } from 'react-router';
import { BuyerResultPage } from './buyer.tsx';
import { SellerResultPage } from './seller.tsx';

export const resultRoutes: RouteObject[] = [
  { path: '/buyer/auctions/:auctionId/result', element: <BuyerResultPage /> },
  { path: '/seller/auctions/:auctionId/result', element: <SellerResultPage /> },
];
