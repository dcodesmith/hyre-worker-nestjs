import { execSync } from "node:child_process";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { vi } from "vitest";
import { createPrismaPgAdapter } from "../src/modules/database/prisma-pg-adapter.helper";

declare global {
  // eslint-disable-next-line no-var
  var __E2E_WORKER_ISOLATION_INITIALIZED__: boolean | undefined;
  // eslint-disable-next-line no-var
  var __E2E_REDIS_REJECTION_HANDLER_ATTACHED__: boolean | undefined;
}

function getWorkerId(): string {
  return process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? "0";
}

function parseWorkerId(workerId: string): number {
  const parsed = Number.parseInt(workerId, 10);
  if (Number.isNaN(parsed) || !Number.isFinite(parsed)) {
    throw new TypeError(
      `Invalid Vitest worker id "${workerId}" from VITEST_POOL_ID/VITEST_WORKER_ID; expected numeric string`,
    );
  }
  return parsed;
}

function withSchema(databaseUrl: string, schema: string): string {
  const url = new URL(databaseUrl);
  url.searchParams.set("schema", schema);
  return url.toString();
}

function withRedisDb(redisUrl: string, dbIndex: number): string {
  const url = new URL(redisUrl);
  url.pathname = `/${dbIndex}`;
  return url.toString();
}

async function initializeWorkerIsolation(): Promise<void> {
  if (globalThis.__E2E_WORKER_ISOLATION_INITIALIZED__) {
    return;
  }

  const baseDatabaseUrl = process.env.DATABASE_URL;
  const baseRedisUrl = process.env.REDIS_URL;

  if (!baseDatabaseUrl) {
    throw new Error("DATABASE_URL is not set in e2e setup");
  }
  if (!baseRedisUrl) {
    throw new Error("REDIS_URL is not set in e2e setup");
  }

  const workerId = getWorkerId();
  const workerIdNumber = parseWorkerId(workerId);
  // Include the process id. Vitest can start a replacement worker with the same
  // pool id before the previous process finishes, and both would otherwise share
  // one schema. Setup drops indexes while a payout transaction locks the stage
  // request and then the verification row, which deadlocks and surfaces as 500.
  const schema = `e2e_w${workerId}_p${process.pid}`;
  const workerDatabaseUrl = withSchema(baseDatabaseUrl, schema);
  // Redis default database count is 16 (0-15). Keep worker DB index in-range.
  const workerRedisDb = Math.abs(workerIdNumber % 16);
  const workerRedisUrl = withRedisDb(baseRedisUrl, workerRedisDb);

  // Scope each worker to isolated database schema and Redis DB.
  process.env.DATABASE_URL = workerDatabaseUrl;
  process.env.REDIS_URL = workerRedisUrl;
  process.env.E2E_WORKER_SCHEMA = schema;

  const adminPrisma = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: baseDatabaseUrl,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 300_000,
    }),
  });
  try {
    await adminPrisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  } finally {
    await adminPrisma.$disconnect();
  }

  const prismaEnv = { ...process.env, DATABASE_URL: workerDatabaseUrl };
  try {
    execSync("npx prisma db push", {
      env: prismaEnv,
      stdio: "inherit",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to initialize e2e worker schema "${schema}" with Prisma db push: ${message}`,
    );
  }

  const workerPrisma = new PrismaClient({
    adapter: createPrismaPgAdapter(workerDatabaseUrl, {
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 300_000,
    }),
  });
  try {
    await workerPrisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(820260802)");
      await tx.$executeRawUnsafe("CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public");
      await tx.$executeRawUnsafe(`
        DO $constraint$
        BEGIN
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'Booking_valid_window_check'
              AND connamespace = current_schema()::regnamespace
          ) THEN
            ALTER TABLE "Booking"
            ADD CONSTRAINT "Booking_valid_window_check"
            CHECK ("startDate" < "endDate");
          END IF;
        END
        $constraint$
      `);
      await tx.$executeRawUnsafe(`
        DROP INDEX IF EXISTS "FleetOwnerAccountVerification_one_active_per_user_idx"
      `);
      await tx.$executeRawUnsafe(`
        CREATE UNIQUE INDEX "FleetOwnerAccountVerification_one_active_per_user_idx"
        ON "FleetOwnerAccountVerification"("userId")
        WHERE "status" IN ('DRAFT', 'PROCESSING', 'REVIEW_REQUIRED')
      `);
      await tx.$executeRawUnsafe(`
        DROP INDEX IF EXISTS "FleetOwnerAccountVerificationStageRequest_one_processing_per_stage_idx"
      `);
      await tx.$executeRawUnsafe(`
        CREATE UNIQUE INDEX "FleetOwnerAccountVerificationStageRequest_one_processing_per_stage_idx"
        ON "FleetOwnerAccountVerificationStageRequest"("verificationId", "stage")
        WHERE "status" = 'PROCESSING'
      `);
      await tx.$executeRawUnsafe(`
        DROP INDEX IF EXISTS "User_verified_phoneNumber_key"
      `);
      await tx.$executeRawUnsafe(`
        CREATE UNIQUE INDEX "User_verified_phoneNumber_key"
        ON "User"("phoneNumber")
        WHERE "phoneNumber" IS NOT NULL
          AND "phoneVerifiedAt" IS NOT NULL
      `);
      await tx.$executeRawUnsafe(`
        DROP INDEX IF EXISTS "ChauffeurVerification_approved_ninHash_key"
      `);
      await tx.$executeRawUnsafe(`
        CREATE UNIQUE INDEX "ChauffeurVerification_approved_ninHash_key"
        ON "ChauffeurVerification"("ninHash")
        WHERE "ninHash" IS NOT NULL AND "status" = 'APPROVED'::"ChauffeurVerificationStatus"
      `);
      await tx.$executeRawUnsafe(`
        DROP INDEX IF EXISTS "ChauffeurVerification_approved_driversLicenseHash_key"
      `);
      await tx.$executeRawUnsafe(`
        CREATE UNIQUE INDEX "ChauffeurVerification_approved_driversLicenseHash_key"
        ON "ChauffeurVerification"("driversLicenseHash")
        WHERE "driversLicenseHash" IS NOT NULL AND "status" = 'APPROVED'::"ChauffeurVerificationStatus"
      `);
      await tx.$executeRawUnsafe(`
        DO $constraint$
        BEGIN
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'Booking_car_active_window_excl'
              AND connamespace = current_schema()::regnamespace
          ) THEN
            ALTER TABLE "Booking"
            ADD CONSTRAINT "Booking_car_active_window_excl"
            EXCLUDE USING gist (
              "carId" WITH =,
              tsrange(
                "startDate",
                "endDate" + INTERVAL '2 hours',
                '[)'
              ) WITH &&
            )
            WHERE (
              "deletedAt" IS NULL
              AND "status" IN (
                'PENDING'::"BookingStatus",
                'CONFIRMED'::"BookingStatus",
                'ACTIVE'::"BookingStatus"
              )
            );
          END IF;
        END
        $constraint$
      `);
      await tx.$executeRawUnsafe(`
        DO $constraint$
        BEGIN
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'Booking_chauffeur_active_window_excl'
              AND connamespace = current_schema()::regnamespace
          ) THEN
            ALTER TABLE "Booking"
            ADD CONSTRAINT "Booking_chauffeur_active_window_excl"
            EXCLUDE USING gist (
              "chauffeurId" WITH =,
              tsrange(
                "startDate",
                "endDate" + INTERVAL '2 hours',
                '[)'
              ) WITH &&
            )
            WHERE (
              "chauffeurId" IS NOT NULL
              AND "deletedAt" IS NULL
              AND "status" IN (
                'PENDING'::"BookingStatus",
                'CONFIRMED'::"BookingStatus",
                'ACTIVE'::"BookingStatus"
              )
            );
          END IF;
        END
        $constraint$
      `);
    });

    const roles = ["user", "fleetOwner", "admin", "staff", "chauffeur"];
    for (const roleName of roles) {
      await workerPrisma.role.upsert({
        where: { name: roleName },
        update: {},
        create: { name: roleName, description: `${roleName} role` },
      });
    }
  } finally {
    await workerPrisma.$disconnect();
  }

  globalThis.__E2E_WORKER_ISOLATION_INITIALIZED__ = true;
}

await initializeWorkerIsolation();

if (!globalThis.__E2E_REDIS_REJECTION_HANDLER_ATTACHED__) {
  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    // Ignore known BullMQ/ioredis teardown race when test containers shut down.
    if (message.includes("Connection is closed.")) {
      return;
    }
    // Surface unexpected rejections to fail the test run.
    // eslint-disable-next-line no-console
    console.error("Unhandled rejection in e2e tests:", reason);
    setImmediate(() => {
      throw reason instanceof Error ? reason : new Error(message);
    });
  });
  globalThis.__E2E_REDIS_REJECTION_HANDLER_ATTACHED__ = true;
}

// Mock email template rendering functions to avoid React dependency in e2e tests
// The NotificationProcessor imports these functions which use react-email (React)
// Since BullMQ workers are created independently of NestJS DI, we need to mock at module level
vi.mock("../src/templates/emails", () => ({
  renderBookingConfirmationEmail: vi
    .fn()
    .mockResolvedValue("<html>Mocked booking confirmation</html>"),
  renderBookingExtensionConfirmationEmail: vi
    .fn()
    .mockResolvedValue("<html>Mocked booking extension confirmation</html>"),
  renderBookingStatusUpdateEmail: vi.fn().mockResolvedValue("<html>Mocked status update</html>"),
  renderBookingReminderEmail: vi.fn().mockResolvedValue("<html>Mocked reminder</html>"),
  renderAuthOTPEmail: vi.fn().mockResolvedValue("<html>Mocked OTP email</html>"),
  renderGuestBookingAccessEmail: vi
    .fn()
    .mockImplementation(({ accessUrl }) =>
      Promise.resolve(`<a href="${accessUrl}">View booking</a>`),
    ),
  renderChauffeurInvitationEmail: vi
    .fn()
    .mockImplementation(({ inviteUrl }) =>
      Promise.resolve(`<a href="${inviteUrl}">Start chauffeur verification</a>`),
    ),
  renderFleetOwnerNewBookingEmail: vi
    .fn()
    .mockResolvedValue("<html>Mocked fleet owner notification</html>"),
  renderReviewReceivedEmailForOwner: vi
    .fn()
    .mockResolvedValue("<html>Mocked review received for owner</html>"),
  renderReviewReceivedEmailForChauffeur: vi
    .fn()
    .mockResolvedValue("<html>Mocked review received for chauffeur</html>"),
}));

// Mock the EmailService to prevent actual API calls to Resend during e2e tests
vi.mock("../src/modules/notification/email.service", () => ({
  EmailService: vi.fn().mockImplementation(() => ({
    sendEmail: vi.fn().mockResolvedValue(undefined),
  })),
}));
