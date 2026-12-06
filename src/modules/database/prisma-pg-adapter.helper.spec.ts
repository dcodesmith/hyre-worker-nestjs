import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrismaPgConstructor } = vi.hoisted(() => ({
  mockPrismaPgConstructor: vi.fn(),
}));

vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: mockPrismaPgConstructor,
}));

import { createPrismaPgAdapter, extractCustomPostgresSchema } from "./prisma-pg-adapter.helper";

describe("prisma-pg-adapter.helper", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("extractCustomPostgresSchema", () => {
    it("returns undefined when DATABASE_URL is missing, unparseable, or uses public", () => {
      expect(extractCustomPostgresSchema(undefined)).toBeUndefined();
      expect(extractCustomPostgresSchema("not-a-valid-url")).toBeUndefined();
      expect(
        extractCustomPostgresSchema("postgresql://user:pass@localhost:5432/hyre"),
      ).toBeUndefined();
      expect(
        extractCustomPostgresSchema("postgresql://user:pass@localhost:5432/hyre?schema=public"),
      ).toBeUndefined();
    });

    it("returns trimmed custom schema names and rejects unsafe identifiers", () => {
      expect(
        extractCustomPostgresSchema(
          "postgresql://user:pass@localhost:5432/hyre?schema=e2e_w2_p10581",
        ),
      ).toBe("e2e_w2_p10581");

      expect(() =>
        extractCustomPostgresSchema(
          "postgresql://user:pass@localhost:5432/hyre?schema=bad-schema;DROP",
        ),
      ).toThrow('Invalid PostgreSQL schema name: "bad-schema;DROP"');
    });
  });

  describe("createPrismaPgAdapter", () => {
    it("omits search_path and schema options when no custom schema is present", () => {
      const url = "postgresql://user:pass@localhost:5432/hyre";
      createPrismaPgAdapter(url);
      expect(mockPrismaPgConstructor).toHaveBeenCalledWith({
        connectionString: url,
      });

      vi.clearAllMocks();
      const publicUrl = "postgresql://user:pass@localhost:5432/hyre?schema=public";
      createPrismaPgAdapter(publicUrl, { connectionTimeoutMillis: 5000 });
      expect(mockPrismaPgConstructor).toHaveBeenCalledWith({
        connectionString: publicUrl,
        connectionTimeoutMillis: 5000,
      });
    });

    it("passes search_path, pool options, and schema option when custom schema is specified", () => {
      const url = "postgresql://user:pass@localhost:5432/hyre?schema=e2e_w2_p10581";
      createPrismaPgAdapter(url, {
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 300_000,
      });

      expect(mockPrismaPgConstructor).toHaveBeenCalledWith(
        {
          connectionString: url,
          connectionTimeoutMillis: 5_000,
          idleTimeoutMillis: 300_000,
          options: "-c search_path=e2e_w2_p10581,public",
        },
        { schema: "e2e_w2_p10581" },
      );
    });

    it("merges existing options query parameter and poolOptions.options cleanly", () => {
      const url =
        "postgresql://user:pass@localhost:5432/hyre?schema=e2e_w1_p1&options=-c%20statement_timeout%3D5000";
      createPrismaPgAdapter(url, { options: "-c lock_timeout=1000" });

      expect(mockPrismaPgConstructor).toHaveBeenCalledWith(
        {
          connectionString: "postgresql://user:pass@localhost:5432/hyre?schema=e2e_w1_p1",
          options: "-c statement_timeout=5000 -c lock_timeout=1000 -c search_path=e2e_w1_p1,public",
        },
        { schema: "e2e_w1_p1" },
      );
    });
  });
});
