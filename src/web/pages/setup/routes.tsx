// Login, setup and seller onboarding routes (T09).
import type { RouteObject } from 'react-router';
import { Home, Login } from './auth.tsx';
import { BuyerHome, CreateAuction } from './buyer.tsx';
import { AcceptInvite, ResubmitProfile } from './onboarding.tsx';
import { SellerHome } from './seller.tsx';

export const setupRoutes: RouteObject[] = [
  { path: '/', element: <Home /> },
  { path: '/login', element: <Login /> },
  { path: '/invite/:token', element: <AcceptInvite /> },
  { path: '/buyer', element: <BuyerHome /> },
  { path: '/buyer/auctions/new', element: <CreateAuction /> },
  { path: '/seller', element: <SellerHome /> },
  { path: '/seller/profile/:buyerId', element: <ResubmitProfile /> },
];
