import type { ThrottlerStorage } from "@nestjs/throttler";
import type { ThrottleHitRecord } from "./throttling.helper";

type Entry = { totalHits: number; expiresAt: number; blockExpiresAt: number };

const SWEEP_COOLDOWN_MS = 1_000;

/**
 * Fixed-window in-memory throttler storage with a hard entry cap.
 * Expired entries are dropped lazily on access (and swept on capacity before
 * evicting the oldest live entry), so memory stays bounded without a timer per hit.
 * Times are returned in seconds, matching the default `ThrottlerStorageService`.
 */
export class BoundedThrottlerStorage implements ThrottlerStorage {
  private readonly entries = new Map<string, Entry>();
  private nextSweepAt = 0;

  constructor(private readonly maxEntries = 20_000) {}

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

    if (entry && this.isExpired(entry, now)) {
      this.entries.delete(id);
      entry = undefined;
    }

    if (!entry) {
      if (this.entries.size >= this.maxEntries) {
        this.evict(now);
      }
      entry = { totalHits: 0, expiresAt: now + ttl, blockExpiresAt: 0 };
      this.entries.set(id, entry);
    }

    if (!entry.blockExpiresAt) {
      entry.totalHits += 1;
      if (entry.totalHits > limit) {
        entry.blockExpiresAt = blockDuration > 0 ? now + blockDuration : entry.expiresAt;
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

  private isExpired(entry: Entry, now: number): boolean {
    return (entry.blockExpiresAt || entry.expiresAt) <= now;
  }

  private evict(now: number): void {
    if (now >= this.nextSweepAt) {
      this.nextSweepAt = now + SWEEP_COOLDOWN_MS;
      for (const [id, entry] of this.entries) {
        if (this.isExpired(entry, now)) this.entries.delete(id);
      }
      if (this.entries.size < this.maxEntries) return;
    }
    const oldest = this.entries.keys().next().value;
    if (oldest !== undefined) this.entries.delete(oldest);
  }
}
