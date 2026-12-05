import type { ThrottlerStorage } from "@nestjs/throttler";
import type { ThrottleHitRecord } from "./throttling.helper";

type Entry = { totalHits: number; expiresAt: number; blockExpiresAt: number };

/**
 * Fixed-window in-memory throttler storage with a hard entry cap.
 * Expired entries are dropped lazily on access (and swept on capacity before
 * evicting the oldest live entry), so memory stays bounded without a timer per hit.
 * Times are returned in seconds, matching the default `ThrottlerStorageService`.
 */
export class BoundedThrottlerStorage implements ThrottlerStorage {
  private readonly entries = new Map<string, Entry>();
  private earliestExpiry = Number.POSITIVE_INFINITY;

  constructor(private readonly maxEntries = 20_000) {}

  reset(): void {
    this.entries.clear();
    this.earliestExpiry = Number.POSITIVE_INFINITY;
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottleHitRecord> {
    const now = Date.now();
    const id = `${throttlerName}:${key}`;
    let entry = this.entries.get(id);

    if (entry && this.expiryOf(entry) <= now) {
      this.entries.delete(id);
      entry = undefined;
    }

    if (!entry) {
      if (this.entries.size >= this.maxEntries) {
        this.evict(now);
      }
      entry = { totalHits: 0, expiresAt: now + ttl, blockExpiresAt: 0 };
      this.entries.set(id, entry);
      if (entry.expiresAt < this.earliestExpiry) {
        this.earliestExpiry = entry.expiresAt;
      }
    }

    if (!entry.blockExpiresAt) {
      entry.totalHits += 1;
      if (entry.totalHits > limit) {
        entry.blockExpiresAt = blockDuration > 0 ? now + blockDuration : entry.expiresAt;
        if (entry.blockExpiresAt < this.earliestExpiry) {
          this.earliestExpiry = entry.blockExpiresAt;
        }
      }
    }

    const isBlocked = entry.blockExpiresAt > now;
    return {
      totalHits: entry.totalHits,
      timeToExpire: Math.max(0, Math.ceil((entry.expiresAt - now) / 1000)),
      isBlocked,
      timeToBlockExpire: isBlocked ? Math.ceil((entry.blockExpiresAt - now) / 1000) : 0,
    };
  }

  private expiryOf(entry: Entry): number {
    return entry.blockExpiresAt || entry.expiresAt;
  }

  private evict(now: number): void {
    if (now >= this.earliestExpiry) {
      let nextExpiry = Number.POSITIVE_INFINITY;
      for (const [id, entry] of this.entries) {
        const expiry = this.expiryOf(entry);
        if (expiry <= now) {
          this.entries.delete(id);
        } else if (expiry < nextExpiry) {
          nextExpiry = expiry;
        }
      }
      this.earliestExpiry = nextExpiry;
      if (this.entries.size < this.maxEntries) return;
    }
    const oldest = this.entries.keys().next().value;
    if (oldest !== undefined) this.entries.delete(oldest);
  }
}
