import { describe, expect, it } from "vitest";
import { fleetOwnerBookingsQuerySchema } from "./fleet-owner-bookings.dto";

describe("fleetOwnerBookingsQuerySchema", () => {
  it("defaults page and limit", () => {
    expect(fleetOwnerBookingsQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
  });

  it("coerces numeric query strings", () => {
    expect(fleetOwnerBookingsQuerySchema.parse({ page: "2", limit: "10" })).toEqual({
      page: 2,
      limit: 10,
    });
  });

  it("rejects pages below 1 and limits above 100", () => {
    expect(fleetOwnerBookingsQuerySchema.safeParse({ page: 0 }).success).toBe(false);
    expect(fleetOwnerBookingsQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(fleetOwnerBookingsQuerySchema.safeParse({ page: 1.5 }).success).toBe(false);
  });

  it("parses optional search, status, and date range filters", () => {
    expect(
      fleetOwnerBookingsQuerySchema.parse({
        q: "  toyota highlander  ",
        status: "CONFIRMED",
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-11-30T23:59:59.999Z",
      }),
    ).toEqual({
      page: 1,
      limit: 20,
      q: "toyota highlander",
      status: "CONFIRMED",
      from: new Date("2026-11-01T00:00:00.000Z"),
      to: new Date("2026-11-30T23:59:59.999Z"),
    });

    expect(fleetOwnerBookingsQuerySchema.parse({ q: "   " })).toEqual({
      page: 1,
      limit: 20,
      q: undefined,
    });
  });

  it("rejects invalid statuses, overly long queries, and inverted date ranges", () => {
    expect(fleetOwnerBookingsQuerySchema.safeParse({ status: "UNKNOWN" }).success).toBe(false);
    expect(fleetOwnerBookingsQuerySchema.safeParse({ q: "a".repeat(101) }).success).toBe(false);
    expect(
      fleetOwnerBookingsQuerySchema.safeParse({
        from: "2026-12-01T00:00:00.000Z",
        to: "2026-11-01T00:00:00.000Z",
      }).success,
    ).toBe(false);
  });
});
