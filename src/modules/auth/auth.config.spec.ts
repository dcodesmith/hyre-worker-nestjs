import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { createAuth, filterSessionResponse } from "./auth.config";

describe("filterSessionResponse", () => {
  it("removes stored client context from session responses", () => {
    const response = {
      user: { id: "user-1" },
      session: {
        id: "session-1",
        ipAddress: "203.0.113.10",
        userAgent: "Hyre/1",
        country: "NG",
      },
    };

    expect(filterSessionResponse("/get-session", response)).toEqual({
      user: { id: "user-1" },
      session: { id: "session-1" },
    });
    expect(filterSessionResponse("/update-session", response)).toEqual({
      user: { id: "user-1" },
      session: { id: "session-1" },
    });
    expect(filterSessionResponse("/list-sessions", [response.session])).toEqual([
      { id: "session-1" },
    ]);
    expect(filterSessionResponse("/sign-in/email-otp", response)).toBeUndefined();
  });
});

describe("createAuth reviewer static OTP concurrency", () => {
  it("does not email the static reviewer OTP when a concurrent fleetOwner request flips pendingRoles mid-flight", async () => {
    const reviewerEmail = "reviewer-race@tripdly.com";
    const reviewerOtp = "042917";
    const sendOTPEmail = vi.fn().mockResolvedValue(undefined);
    let injectedConcurrentRequest = false;

    const verifications = new Map<string, Record<string, unknown>>();
    const stubPrisma = {
      verification: {
        deleteMany: vi.fn(async ({ where }: { where?: { identifier?: string } }) => {
          if (where?.identifier) verifications.delete(where.identifier);
          return { count: 1 };
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            id: `verif-${verifications.size + 1}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          };
          verifications.set(String(data.identifier), row);

          if (!injectedConcurrentRequest) {
            injectedConcurrentRequest = true;
            const fleetOwnerReq = new Request(
              "http://localhost:3000/api/auth/email-otp/send-verification-otp",
              {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  origin: "http://localhost:5173",
                  referer: "http://localhost:5173/fleet-owner/login",
                },
                body: JSON.stringify({
                  email: reviewerEmail,
                  type: "sign-in",
                  role: "fleetOwner",
                }),
              },
            );
            const concurrentResponse = await auth.handler(fleetOwnerReq);
            expect(concurrentResponse.status).toBe(200);
          }

          return row;
        }),
        findFirst: vi.fn(async ({ where }: { where?: { identifier?: string } }) => {
          if (!where?.identifier) return null;
          return verifications.get(where.identifier) ?? null;
        }),
        findMany: vi.fn(async ({ where }: { where?: { identifier?: string } }) => {
          const row = where?.identifier ? verifications.get(where.identifier) : undefined;
          return row ? [row] : [];
        }),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      user: {
        findFirst: vi.fn(async () => null),
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
    } as unknown as PrismaClient;

    const auth = createAuth({
      prisma: stubPrisma,
      sessionSecret: "test-session-secret-at-least-32-characters-long",
      authBaseUrl: "http://localhost:3000",
      trustedOrigins: ["http://localhost:3000", "http://localhost:5173"],
      sendOTPEmail,
      secureCookies: false,
      enableRateLimit: false,
      reviewerAuth: {
        email: reviewerEmail,
        otp: reviewerOtp,
      },
      roleValidation: {
        validateRoleForClient: vi.fn().mockReturnValue(true),
        validateExistingUserRole: vi.fn().mockResolvedValue(true),
        getUserRolesByEmail: vi.fn().mockResolvedValue([]),
        isExistingUser: vi.fn().mockResolvedValue(false),
        assignRoleToNewUser: vi.fn().mockResolvedValue(undefined),
        assignReferralCodeToNewUser: vi.fn().mockResolvedValue("REF12345"),
        validateReferralCodeForSignup: vi.fn().mockResolvedValue(null),
        savePendingReferralForSignup: vi.fn().mockResolvedValue(undefined),
        assignPendingReferralToNewUser: vi.fn().mockResolvedValue(undefined),
        getUserRoles: vi.fn().mockResolvedValue(["user"]),
        claimGuestBookingsForUser: vi.fn().mockResolvedValue(undefined),
      },
    });

    const userReq = new Request("http://localhost:3000/api/auth/email-otp/send-verification-otp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-client-type": "mobile",
      },
      body: JSON.stringify({
        email: reviewerEmail,
        type: "sign-in",
      }),
    });

    const response = await auth.handler(userReq);
    expect(response.status).toBe(200);
    expect(sendOTPEmail).toHaveBeenCalledTimes(1);
    const emailedOtps = sendOTPEmail.mock.calls.map(([, otp]) => otp as string);
    expect(emailedOtps).not.toContain(reviewerOtp);
  });
});
