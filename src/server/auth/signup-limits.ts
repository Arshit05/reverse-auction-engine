// Sign-up limits (SEC-082): per IP 5 per hour and 20 per 24 h; global 100 per hour (/signup only).
// In-memory, single instance, reset on restart (accepted). Callers take a slot only after the request
// passed schema and policy checks (400s never count) and before any argon2 work, so a burst cannot
// outrun the limit by much.
import { ipKeyGenerator } from 'express-rate-limit';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MAX_KEYS = 50_000; // memory bound under an IP flood; oldest entries are dropped first

interface Window { start: number; count: number }

export interface SignupLimiter {
  /** Takes one slot. `global: false` is the invite new-account path (per-IP only). False = over the limit. */
  take: (ip: string, options: { global: boolean }) => boolean;
}

export const DEFAULT_SIGNUP_LIMITS = { perHour: 5, perDay: 20, globalPerHour: 100 };

export function createSignupLimiter(
  onGlobalLimit: () => void,
  now: () => number = Date.now,
  limits = DEFAULT_SIGNUP_LIMITS,
): SignupLimiter {
  const hourly = new Map<string, Window>();
  const daily = new Map<string, Window>();
  const global: Window = { start: 0, count: 0 };
  let warnedFor = -1;

  // IPv6 addresses are grouped by /64, as in the login limiter, so one host cannot rotate addresses.
  const keyOf = (ip: string) => ipKeyGenerator(ip);

  const current = (map: Map<string, Window>, key: string, span: number, t: number): Window => {
    let w = map.get(key);
    if (!w || t - w.start >= span) {
      if (!w && map.size >= MAX_KEYS) map.delete(map.keys().next().value as string);
      w = { start: t, count: 0 };
      map.set(key, w);
    }
    return w;
  };

  return {
    take(rawIp, { global: useGlobal }) {
      const ip = keyOf(rawIp);
      const t = now();
      const h = current(hourly, ip, HOUR, t);
      const d = current(daily, ip, DAY, t);
      if (h.count >= limits.perHour || d.count >= limits.perDay) return false;
      if (useGlobal) {
        if (t - global.start >= HOUR) { global.start = t; global.count = 0; }
        if (global.count >= limits.globalPerHour) {
          if (warnedFor !== global.start) { warnedFor = global.start; onGlobalLimit(); }
          return false;
        }
        global.count += 1;
      }
      h.count += 1;
      d.count += 1;
      return true;
    },
  };
}
