// Rev 9 per-user abuse limits (SEC-104): join requests per seller, business-name changes per buyer.
// In-memory fixed windows, single instance, reset on restart (accepted, same as SEC-082/092).
// Callers `reserve` before the work, so concurrent calls cannot pass the check together, and give the
// use back for outcomes that do not count.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MAX_KEYS = 50_000; // memory bound; oldest entries are dropped first

interface Window { start: number; count: number }

export interface UserLimits { perHour?: number; perDay: number }

export interface UserLimiter {
  /**
   * Checks and counts one use in a single synchronous step. Returns a function that gives the use back,
   * or null when the key has used up its hourly or daily allowance.
   */
  reserve: (key: string) => (() => void) | null;
}

export const JOIN_REQUEST_LIMITS: UserLimits = { perHour: 10, perDay: 30 };
export const DISPLAY_NAME_LIMITS: UserLimits = { perDay: 5 };

export function createUserLimiter(limits: UserLimits, now: () => number = Date.now): UserLimiter {
  const hourly = new Map<string, Window>();
  const daily = new Map<string, Window>();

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
    reserve(key) {
      const t = now();
      const used: Window[] = [];
      if (limits.perHour !== undefined) {
        const hour = current(hourly, key, HOUR, t);
        if (hour.count >= limits.perHour) return null;
        used.push(hour);
      }
      const day = current(daily, key, DAY, t);
      if (day.count >= limits.perDay) return null;
      used.push(day);
      for (const w of used) w.count += 1;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        // The same window objects, so a refund after a rollover never lowers the new window.
        for (const w of used) w.count -= 1;
      };
    },
  };
}
