import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import { PinoLogger } from "nestjs-pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";

const { mockQueryHandlers, mockDisconnect, mockConnect } = vi.hoisted(() => {
  const mockQueryHandlers: Array<
    (event: { duration: number; query: string; params: string }) => void
  > = [];
  return {
    mockQueryHandlers,
    mockConnect: vi.fn().mockResolvedValue(undefined),
    mockDisconnect: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@prisma/adapter-pg", () => ({
  PrismaPg: vi.fn(),
}));

vi.mock("@prisma/client", () => {
  class MockPrismaClient {
    $on(
      event: string,
      handler: (event: { duration: number; query: string; params: string }) => void,
    ) {
      if (event === "query") {
        mockQueryHandlers.push(handler);
      }
    }

    $connect = mockConnect;
    $disconnect = mockDisconnect;
  }

  return {
    Prisma: {
      PrismaClientKnownRequestError: class extends Error {
        code = "";
      },
      sql: vi.fn(),
    },
    PrismaClient: MockPrismaClient,
  };
});

import { DatabaseService } from "./database.service";

async function createDatabaseTestingModule(
  envValues: Record<string, unknown>,
): Promise<TestingModule> {
  return Test.createTestingModule({
    providers: [
      DatabaseService,
      {
        provide: ConfigService,
        useValue: {
          get: vi.fn((key: string, defaultValue?: unknown) =>
            key in envValues ? envValues[key] : defaultValue,
          ),
        },
      },
    ],
  })
    .useMocker(mockPinoLoggerToken)
    .compile();
}

describe("DatabaseService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQueryHandlers.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs slow queries on Fly dev (NODE_ENV=production, APP_ENV=development) without params", async () => {
    const moduleRef = await createDatabaseTestingModule({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/hyre",
      NODE_ENV: "production",
      APP_ENV: "development",
    });
    const logger = moduleRef.get(PinoLogger);

    expect(mockQueryHandlers).toHaveLength(1);

    mockQueryHandlers[0]({
      duration: 120,
      query: 'SELECT * FROM "Car" WHERE id = $1',
      params: '["secret-param"]',
    });
    expect(logger.warn).not.toHaveBeenCalled();

    mockQueryHandlers[0]({
      duration: 650,
      query: 'SELECT * FROM "Car" WHERE id = $1',
      params: '["secret-param"]',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      {
        durationMs: 650,
        thresholdMs: 500,
        query: 'SELECT * FROM "Car" WHERE id = $1',
        paramsLength: 16,
      },
      "Prisma slow query detected",
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls[0])).not.toContain("secret-param");

    await moduleRef.close();
  });

  it("keeps slow query logging off in production when threshold is omitted or blank", async () => {
    const prodOmitted = await createDatabaseTestingModule({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/hyre",
      NODE_ENV: "production",
      APP_ENV: "production",
    });
    expect(mockQueryHandlers).toHaveLength(0);
    await prodOmitted.close();

    const prodBlank = await createDatabaseTestingModule({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/hyre",
      NODE_ENV: "production",
      APP_ENV: "production",
      SLOW_QUERY_THRESHOLD_MS: "",
    });
    expect(mockQueryHandlers).toHaveLength(0);
    await prodBlank.close();
  });

  it("enables slow query logging in production when SLOW_QUERY_THRESHOLD_MS is a positive number", async () => {
    const prodExplicit = await createDatabaseTestingModule({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/hyre",
      NODE_ENV: "production",
      APP_ENV: "production",
      SLOW_QUERY_THRESHOLD_MS: 250,
    });
    const logger = prodExplicit.get(PinoLogger);
    expect(mockQueryHandlers).toHaveLength(1);

    mockQueryHandlers[0]({
      duration: 300,
      query: 'SELECT id FROM "Car"',
      params: "[]",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 300, thresholdMs: 250 }),
      "Prisma slow query detected",
    );

    await prodExplicit.close();
  });

  it("falls back to the 500ms default in dev when SLOW_QUERY_THRESHOLD_MS is blank", async () => {
    const devBlank = await createDatabaseTestingModule({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/hyre",
      NODE_ENV: "production",
      APP_ENV: "development",
      SLOW_QUERY_THRESHOLD_MS: "",
    });
    const logger = devBlank.get(PinoLogger);

    mockQueryHandlers[0]({
      duration: 10,
      query: 'SELECT id FROM "Car"',
      params: "[]",
    });
    expect(logger.warn).not.toHaveBeenCalled();

    await devBlank.close();
  });
});
