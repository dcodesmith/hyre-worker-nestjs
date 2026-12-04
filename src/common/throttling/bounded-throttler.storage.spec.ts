import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundedThrottlerStorage } from "./bounded-throttler.storage";

describe("BoundedThrottlerStorage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts hits within the window and resets after it expires", async () => {
    const storage = new BoundedThrottlerStorage();

    await storage.increment("ip", 60_000, 5, 60_000, "default");
    await expect(storage.increment("ip", 60_000, 5, 60_000, "default")).resolves.toEqual({
      totalHits: 2,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });

    vi.setSystemTime(60_000);

    await expect(storage.increment("ip", 60_000, 5, 60_000, "default")).resolves.toMatchObject({
      totalHits: 1,
      isBlocked: false,
    });
  });

  it("blocks past the limit until the block duration expires", async () => {
    const storage = new BoundedThrottlerStorage();

    await storage.increment("ip", 60_000, 1, 120_000, "default");
    await expect(storage.increment("ip", 60_000, 1, 120_000, "default")).resolves.toMatchObject({
      totalHits: 2,
      isBlocked: true,
      timeToBlockExpire: 120,
    });

    vi.setSystemTime(90_000);
    await expect(storage.increment("ip", 60_000, 1, 120_000, "default")).resolves.toMatchObject({
      totalHits: 2,
      isBlocked: true,
      timeToBlockExpire: 30,
    });

    vi.setSystemTime(120_000);
    await expect(storage.increment("ip", 60_000, 1, 120_000, "default")).resolves.toMatchObject({
      totalHits: 1,
      isBlocked: false,
    });
  });

  it("tracks throttler names independently", async () => {
    const storage = new BoundedThrottlerStorage();

    await storage.increment("ip", 60_000, 5, 60_000, "default");

    await expect(storage.increment("ip", 60_000, 5, 60_000, "other")).resolves.toMatchObject({
      totalHits: 1,
    });
  });

  it("evicts the oldest entry when full", async () => {
    const storage = new BoundedThrottlerStorage(2);

    await storage.increment("a", 60_000, 5, 60_000, "default");
    await storage.increment("a", 60_000, 5, 60_000, "default");
    await storage.increment("b", 60_000, 5, 60_000, "default");
    await storage.increment("c", 60_000, 5, 60_000, "default");

    await expect(storage.increment("b", 60_000, 5, 60_000, "default")).resolves.toMatchObject({
      totalHits: 2,
    });
    await expect(storage.increment("a", 60_000, 5, 60_000, "default")).resolves.toMatchObject({
      totalHits: 1,
    });
  });

  it("blocks for the remaining window when blockDuration is 0", async () => {
    const storage = new BoundedThrottlerStorage();

    await storage.increment("ip", 60_000, 1, 0, "default");
    vi.setSystemTime(20_000);

    await expect(storage.increment("ip", 60_000, 1, 0, "default")).resolves.toEqual({
      totalHits: 2,
      timeToExpire: 40,
      isBlocked: true,
      timeToBlockExpire: 40,
    });

    vi.setSystemTime(60_000);
    await expect(storage.increment("ip", 60_000, 1, 0, "default")).resolves.toMatchObject({
      totalHits: 1,
      isBlocked: false,
    });
  });

  it("reclaims consecutive short-lived expired entries before evicting a live block", async () => {
    const storage = new BoundedThrottlerStorage(2);

    await storage.increment("blocked", 3_600_000, 1, 3_600_000, "default");
    await expect(
      storage.increment("blocked", 3_600_000, 1, 3_600_000, "default"),
    ).resolves.toMatchObject({ isBlocked: true });
    await storage.increment("short-1", 100, 5, 100, "default");

    vi.setSystemTime(100);
    await storage.increment("short-2", 100, 5, 100, "default");

    vi.setSystemTime(200);
    await storage.increment("short-3", 100, 5, 100, "default");

    await expect(
      storage.increment("blocked", 3_600_000, 1, 3_600_000, "default"),
    ).resolves.toMatchObject({
      totalHits: 2,
      isBlocked: true,
    });
  });

  it("clears all tracked entries on reset", async () => {
    const storage = new BoundedThrottlerStorage();

    await storage.increment("ip-1", 60_000, 1, 60_000, "default");
    await expect(storage.increment("ip-1", 60_000, 1, 60_000, "default")).resolves.toMatchObject({
      isBlocked: true,
    });

    storage.reset();

    await expect(storage.increment("ip-1", 60_000, 1, 60_000, "default")).resolves.toMatchObject({
      totalHits: 1,
      isBlocked: false,
    });
  });
});
