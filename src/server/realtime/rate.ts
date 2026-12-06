// Per-socket token bucket (SEC-046). In memory: one instance by design (ARCH section 1).

export class TokenBucket {
  private readonly ratePerSec: number;
  private readonly burst: number;
  private readonly now: () => number;
  private tokens: number;
  private last: number;

  /** `ratePerSec` tokens are added each second, up to `burst`. */
  constructor(ratePerSec: number, burst: number, now: () => number = Date.now) {
    this.ratePerSec = ratePerSec;
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.last = now();
  }

  /** Takes one token; false when the bucket is empty. */
  take(): boolean {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.ratePerSec);
    this.last = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export const BID_RATE = { perSec: 5, burst: 10 } as const; // SEC-046: place_bid 5/s, burst 10
export const JOIN_RATE = { perSec: 1, burst: 5 } as const;
export const MAX_SOCKETS_PER_USER_PER_AUCTION = 3; // SEC-046
