import { ConfigService } from "@nestjs/config";
import { Test, TestingModule } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { EnvConfig } from "src/config/env.config";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { DatabaseService } from "../database/database.service";
import { ReferralProgramService } from "../referral/referral-program.service";
import { createAuth } from "./auth.config";
import { ADMIN, FLEET_OWNER, MOBILE, STAFF, USER, WEB } from "./auth.const";
import {
  AuthErrorCode,
  type AuthErrorCodeValue,
  AuthInternalServerException,
  AuthNotFoundException,
  AuthRoleAssignmentConflictException,
  AuthUnauthorizedException,
} from "./auth.error";
import { AuthService } from "./auth.service";
import { AuthEmailService } from "./auth-email.service";

// Mock createAuth
vi.mock("./auth.config", () => ({
  createAuth: vi.fn().mockReturnValue({
    api: {
      getSession: vi.fn(),
    },
  }),
}));

describe("AuthService", () => {
  let service: AuthService;

  const mockConfigService = {
    get: vi.fn(),
  };

  const mockDatabaseService: {
    $transaction?: ReturnType<typeof vi.fn>;
    $executeRaw?: ReturnType<typeof vi.fn>;
    $queryRaw?: ReturnType<typeof vi.fn>;
    user?: {
      findUnique: ReturnType<typeof vi.fn>;
      findFirst?: ReturnType<typeof vi.fn>;
      update?: ReturnType<typeof vi.fn>;
    };
    referralAttribution?: {
      create: ReturnType<typeof vi.fn>;
    };
    pendingReferralSignup?: {
      delete: ReturnType<typeof vi.fn>;
      deleteMany: ReturnType<typeof vi.fn>;
      createMany: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
    };
  } = {};

  const mockAuthEmailService = {
    sendOTPEmail: vi.fn(),
  };

  const mockReferralProgramService = {
    getActiveProgram: vi.fn(),
    getActiveProgramForTransaction: vi.fn(),
  };

  const baseConfig = {
    SESSION_SECRET: "test-secret-at-least-32-characters-long",
    AUTH_BASE_URL: "https://api.example.com",
    TRUSTED_ORIGINS: ["https://example.com"],
    NODE_ENV: "production",
  } satisfies Record<
    keyof Pick<EnvConfig, "SESSION_SECRET" | "AUTH_BASE_URL" | "TRUSTED_ORIGINS" | "NODE_ENV">,
    string | string[]
  >;

  const setupTestModule = async (
    overrides: Partial<
      typeof baseConfig & {
        APP_ENV: EnvConfig["APP_ENV"];
        LOCAL_WEB_ORIGINS: EnvConfig["LOCAL_WEB_ORIGINS"];
        APP_REVIEW_EMAIL: EnvConfig["APP_REVIEW_EMAIL"];
        APP_REVIEW_OTP: EnvConfig["APP_REVIEW_OTP"];
      }
    > = {},
  ) => {
    const config = { ...baseConfig, ...overrides };

    mockConfigService.get.mockImplementation((key: keyof EnvConfig) => {
      if (key in config) {
        return config[key as keyof typeof config];
      }
      return undefined;
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: DatabaseService, useValue: mockDatabaseService },
        { provide: AuthEmailService, useValue: mockAuthEmailService },
        { provide: ReferralProgramService, useValue: mockReferralProgramService },
        {
          provide: ConfigService<EnvConfig>,
          useValue: mockConfigService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<AuthService>(AuthService);
    service.onModuleInit();
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    await setupTestModule();
  });

  const mockRoleAssignmentTransaction = () => {
    mockDatabaseService.$queryRaw = vi.fn().mockResolvedValue([{ id: "user-1" }]);
    mockDatabaseService.$transaction = vi.fn(async (callback) =>
      callback({
        user: mockDatabaseService.user,
        $queryRaw: mockDatabaseService.$queryRaw,
      }),
    );
  };

  const expectProblemDetail = async (
    promise: Promise<unknown>,
    {
      errorClass,
      errorCode,
      title,
      detail,
    }: {
      errorClass: abstract new (...args: unknown[]) => Error;
      errorCode: AuthErrorCodeValue;
      title: string;
      detail: string;
    },
  ) => {
    await expect(promise).rejects.toBeInstanceOf(errorClass);
    await expect(promise).rejects.toMatchObject({
      response: expect.objectContaining({
        errorCode,
        title,
        detail,
      }),
    });
  };

  describe("validateRoleForClient", () => {
    beforeEach(async () => {
      await setupTestModule();
    });

    describe("mobile client", () => {
      it("should allow user role for mobile client", () => {
        const result = service.validateRoleForClient({
          role: USER,
          origin: null,
          clientType: MOBILE,
        });
        expect(result).toBe(true);
      });

      it("should reject fleetOwner role for mobile client", () => {
        const result = service.validateRoleForClient({
          role: FLEET_OWNER,
          origin: null,
          clientType: MOBILE,
        });
        expect(result).toBe(false);
      });

      it("should reject admin role for mobile client", () => {
        const result = service.validateRoleForClient({
          role: ADMIN,
          origin: null,
          clientType: MOBILE,
        });
        expect(result).toBe(false);
      });

      it("should reject staff role for mobile client", () => {
        const result = service.validateRoleForClient({
          role: STAFF,
          origin: null,
          clientType: MOBILE,
        });
        expect(result).toBe(false);
      });
    });

    describe("web client without origin", () => {
      it("should reject any role when no origin and not mobile", () => {
        const result = service.validateRoleForClient({
          role: USER,
          origin: null,
          clientType: null,
        });
        expect(result).toBe(false);
      });

      it("should reject even with web client type but no origin", () => {
        const result = service.validateRoleForClient({
          role: USER,
          origin: null,
          clientType: WEB,
        });
        expect(result).toBe(false);
      });
    });

    describe("web client with origin (default public auth)", () => {
      it("should allow user role", () => {
        const result = service.validateRoleForClient({
          role: USER,
          origin: "https://example.com",
          clientType: WEB,
        });
        expect(result).toBe(true);
      });

      it("should reject fleetOwner role", () => {
        const result = service.validateRoleForClient({
          role: FLEET_OWNER,
          origin: "https://example.com",
          clientType: WEB,
        });
        expect(result).toBe(false);
      });

      it("should reject admin role", () => {
        const result = service.validateRoleForClient({
          role: ADMIN,
          origin: "https://example.com",
          clientType: WEB,
        });
        expect(result).toBe(false);
      });
    });

    describe("web client accessing /admin path", () => {
      it("should allow admin role", () => {
        const result = service.validateRoleForClient({
          role: ADMIN,
          origin: "https://example.com",
          clientType: WEB,
          referer: "https://example.com/admin/dashboard",
        });
        expect(result).toBe(true);
      });

      it("should allow staff role", () => {
        const result = service.validateRoleForClient({
          role: STAFF,
          origin: "https://example.com",
          clientType: WEB,
          referer: "https://example.com/admin/users",
        });
        expect(result).toBe(true);
      });

      it("should reject user role", () => {
        const result = service.validateRoleForClient({
          role: USER,
          origin: "https://example.com",
          clientType: WEB,
          referer: "https://example.com/admin/dashboard",
        });
        expect(result).toBe(false);
      });

      it("should reject fleetOwner role", () => {
        const result = service.validateRoleForClient({
          role: FLEET_OWNER,
          origin: "https://example.com",
          clientType: WEB,
          referer: "https://example.com/admin/dashboard",
        });
        expect(result).toBe(false);
      });
    });

    describe("web client accessing /fleet-owner path", () => {
      it("should allow fleetOwner role", () => {
        const result = service.validateRoleForClient({
          role: FLEET_OWNER,
          origin: "https://example.com",
          clientType: WEB,
          referer: "https://example.com/fleet-owner/vehicles",
        });
        expect(result).toBe(true);
      });

      it("should reject user role", () => {
        const result = service.validateRoleForClient({
          role: USER,
          origin: "https://example.com",
          clientType: WEB,
          referer: "https://example.com/fleet-owner/dashboard",
        });
        expect(result).toBe(false);
      });

      it("should reject admin role", () => {
        const result = service.validateRoleForClient({
          role: ADMIN,
          origin: "https://example.com",
          clientType: WEB,
          referer: "https://example.com/fleet-owner/dashboard",
        });
        expect(result).toBe(false);
      });
    });

    describe("origin fallback when no referer", () => {
      it("should use origin to detect /admin path when referer is not provided", () => {
        const result = service.validateRoleForClient({
          role: ADMIN,
          origin: "https://example.com/admin",
          clientType: WEB,
        });
        expect(result).toBe(true);
      });
    });

    describe("path matching security", () => {
      it.each([
        {
          name: "reject admin role for paths that contain but don't start with /admin",
          role: ADMIN,
          referer: "https://example.com/not-admin/dashboard",
          expected: false,
        },
        {
          name: "reject fleetOwner role for paths that contain but don't start with /fleet-owner",
          role: FLEET_OWNER,
          referer: "https://example.com/fake-fleet-owner/vehicles",
          expected: false,
        },
        {
          name: "handle malformed referer URLs by falling back to the origin user role",
          role: USER,
          referer: "not-a-valid-url",
          expected: true,
        },
        {
          name: "handle path-only referer strings",
          role: ADMIN,
          referer: "/admin/dashboard",
          expected: true,
        },
        {
          name: "strip query parameters from path-only referer strings",
          role: ADMIN,
          referer: "/admin?query=value",
          expected: true,
        },
        {
          name: "strip fragments from path-only referer strings",
          role: ADMIN,
          referer: "/admin#section",
          expected: true,
        },
        {
          name: "strip both query and fragment from path-only referer strings",
          role: ADMIN,
          referer: "/admin/dashboard?tab=users#section",
          expected: true,
        },
        {
          name: "parse fleet-owner path with query parameters",
          role: FLEET_OWNER,
          referer: "/fleet-owner?vehicle=123",
          expected: true,
        },
        {
          name: "parse fleet-owner path with fragment",
          role: FLEET_OWNER,
          referer: "/fleet-owner#vehicles",
          expected: true,
        },
        {
          name: "normalize path traversal in path-only referer for fleet-owner",
          role: FLEET_OWNER,
          referer: "/fleet-owner/../",
          expected: false,
        },
        {
          name: "normalize path traversal in path-only referer for admin",
          role: ADMIN,
          referer: "/admin/../user",
          expected: false,
        },
        {
          name: "allow user role when path traversal resolves to root",
          role: USER,
          referer: "/fleet-owner/../",
          expected: true,
        },
        {
          name: "reject nested path traversal that leaves the admin directory",
          role: ADMIN,
          referer: "/admin/deep/../../../user",
          expected: false,
        },
        {
          name: "allow path traversal that stays within the admin directory",
          role: ADMIN,
          referer: "/admin/sub/../dashboard",
          expected: true,
        },
        {
          name: "reject admin role for /administrator without a segment boundary",
          role: ADMIN,
          referer: "https://example.com/administrator",
          expected: false,
        },
        {
          name: "reject admin role for /admin-panel without a segment boundary",
          role: ADMIN,
          referer: "https://example.com/admin-panel",
          expected: false,
        },
        {
          name: "allow admin role for exact /admin path",
          role: ADMIN,
          referer: "https://example.com/admin",
          expected: true,
        },
        {
          name: "reject fleetOwner role for /fleet-owners without a segment boundary",
          role: FLEET_OWNER,
          referer: "https://example.com/fleet-owners",
          expected: false,
        },
        {
          name: "allow fleetOwner role for exact /fleet-owner path",
          role: FLEET_OWNER,
          referer: "https://example.com/fleet-owner",
          expected: true,
        },
      ])("should $name", ({ role, referer, expected }) => {
        const result = service.validateRoleForClient({
          role,
          origin: "https://example.com",
          clientType: WEB,
          referer,
        });
        expect(result).toBe(expected);
      });
    });

    describe("untrusted origin validation", () => {
      it.each([
        {
          name: "untrusted origins",
          role: USER,
          origin: "https://evil.com",
        },
        {
          name: "spoofed origin attempting to get fleetOwner role",
          role: FLEET_OWNER,
          origin: "https://evil.com",
          referer: "https://evil.com/fleet-owner/dashboard",
        },
        {
          name: "spoofed origin attempting to get admin role",
          role: ADMIN,
          origin: "https://attacker.com",
          referer: "https://attacker.com/admin/dashboard",
        },
        {
          name: "malformed origin URLs",
          role: USER,
          origin: "not-a-valid-url",
        },
        {
          name: "origin with a different port than trusted",
          role: USER,
          origin: "https://example.com:8080",
        },
        {
          name: "origin with a different protocol than trusted",
          role: USER,
          origin: "http://example.com",
        },
        {
          name: "subdomain when only the root domain is trusted",
          role: USER,
          origin: "https://sub.example.com",
        },
      ])("should reject $name", ({ role, origin, referer }) => {
        const result = service.validateRoleForClient({
          role,
          origin,
          clientType: WEB,
          referer,
        });
        expect(result).toBe(false);
      });
    });

    describe("trusted origin with multiple entries", () => {
      beforeEach(async () => {
        await setupTestModule({
          TRUSTED_ORIGINS: [
            "https://example.com",
            "https://app.example.com",
            "https://admin.example.com",
          ],
        });
      });

      it("should allow any trusted origin", () => {
        const result1 = service.validateRoleForClient({
          role: USER,
          origin: "https://example.com",
          clientType: WEB,
        });
        expect(result1).toBe(true);

        const result2 = service.validateRoleForClient({
          role: USER,
          origin: "https://app.example.com",
          clientType: WEB,
        });
        expect(result2).toBe(true);
      });

      it("should still reject untrusted origins when multiple are configured", () => {
        const result = service.validateRoleForClient({
          role: USER,
          origin: "https://untrusted.example.com",
          clientType: WEB,
        });
        expect(result).toBe(false);
      });
    });

    describe("development API local web origins", () => {
      const localWebOrigins = ["http://localhost:5173", "http://127.0.0.1:5173"] as const;

      describe("APP_ENV=development with NODE_ENV=production", () => {
        beforeEach(async () => {
          await setupTestModule({
            APP_ENV: "development",
            LOCAL_WEB_ORIGINS: [...localWebOrigins],
          });
        });

        it.each(localWebOrigins)("allows the user role from %s", (origin) => {
          expect(
            service.validateRoleForClient({
              role: USER,
              origin,
              clientType: WEB,
            }),
          ).toBe(true);
          expect(service.getTrustedOriginPatterns()).toContain(origin);
          expect(service.getCorsOriginPatterns()).not.toContain(origin);
        });

        it("keeps deployed web origins on CORS and passes local origins to Better Auth", () => {
          expect(service.getCorsOriginPatterns()).toContain("https://example.com");
          expect(vi.mocked(createAuth).mock.lastCall?.[0].trustedOrigins).toEqual(
            expect.arrayContaining([...localWebOrigins, "https://example.com"]),
          );
        });

        it("rejects an origin that was not configured", () => {
          expect(
            service.validateRoleForClient({
              role: USER,
              origin: "http://localhost:3000",
              clientType: WEB,
            }),
          ).toBe(false);
        });

        it("rejects fleetOwner from the local web origin", () => {
          expect(
            service.validateRoleForClient({
              role: FLEET_OWNER,
              origin: "http://localhost:5173",
              clientType: WEB,
            }),
          ).toBe(false);
        });
      });

      it.each(["production", "preview"] as const)(
        "does not trust LOCAL_WEB_ORIGINS when APP_ENV is %s",
        async (appEnv) => {
          await setupTestModule({ APP_ENV: appEnv, LOCAL_WEB_ORIGINS: [...localWebOrigins] });

          for (const origin of localWebOrigins) {
            expect(
              service.validateRoleForClient({
                role: USER,
                origin,
                clientType: WEB,
              }),
            ).toBe(false);
            expect(service.getTrustedOriginPatterns()).not.toContain(origin);
            expect(service.getCorsOriginPatterns()).not.toContain(origin);
          }
          expect(service.getCorsOriginPatterns()).toContain("https://example.com");
        },
      );
    });
  });

  describe("validateExistingUserRole", () => {
    beforeEach(async () => {
      await setupTestModule();
    });

    describe("new user (not found in database)", () => {
      beforeEach(() => {
        mockDatabaseService.user = {
          findUnique: vi.fn(),
          findFirst: vi.fn().mockResolvedValue(null),
        };
      });

      it("should return true for user role (grantable)", async () => {
        const result = await service.validateExistingUserRole("new@example.com", USER);
        expect(result).toBe(true);
      });

      it("should return true for fleetOwner role (grantable)", async () => {
        const result = await service.validateExistingUserRole("new@example.com", FLEET_OWNER);
        expect(result).toBe(true);
      });

      it("should return false for admin role (protected)", async () => {
        const result = await service.validateExistingUserRole("new@example.com", ADMIN);
        expect(result).toBe(false);
      });

      it("should return false for staff role (protected)", async () => {
        const result = await service.validateExistingUserRole("new@example.com", STAFF);
        expect(result).toBe(false);
      });
    });

    describe("existing user", () => {
      it("should return true if existing user has the role", async () => {
        mockDatabaseService.user = {
          findUnique: vi.fn(),
          findFirst: vi.fn().mockResolvedValue({
            id: "user-1",
            email: "existing@example.com",
            roles: [{ name: USER }],
          }),
        };

        const result = await service.validateExistingUserRole(" Existing@Example.com ", USER);
        expect(result).toBe(true);
        expect(mockDatabaseService.user.findFirst).toHaveBeenCalledWith({
          where: {
            email: {
              equals: "Existing@Example.com",
              mode: "insensitive",
            },
          },
          include: { roles: { select: { name: true } } },
        });
      });

      it("should return false if existing user does not have the role", async () => {
        mockDatabaseService.user = {
          findUnique: vi.fn(),
          findFirst: vi.fn().mockResolvedValue({
            id: "user-1",
            email: "existing@example.com",
            roles: [{ name: USER }],
          }),
        };

        const result = await service.validateExistingUserRole("existing@example.com", ADMIN);
        expect(result).toBe(false);
      });

      it("should return true if user has multiple roles including requested", async () => {
        mockDatabaseService.user = {
          findUnique: vi.fn(),
          findFirst: vi.fn().mockResolvedValue({
            id: "user-1",
            email: "admin@example.com",
            roles: [{ name: USER }, { name: ADMIN }],
          }),
        };

        const result = await service.validateExistingUserRole("admin@example.com", ADMIN);
        expect(result).toBe(true);
      });

      it("should return true for admin with existing admin role (protected but already has it)", async () => {
        mockDatabaseService.user = {
          findUnique: vi.fn(),
          findFirst: vi.fn().mockResolvedValue({
            id: "user-1",
            email: "admin@example.com",
            roles: [{ name: ADMIN }],
          }),
        };

        const result = await service.validateExistingUserRole("admin@example.com", ADMIN);
        expect(result).toBe(true);
      });

      it("should return true for staff with existing staff role (protected but already has it)", async () => {
        mockDatabaseService.user = {
          findUnique: vi.fn(),
          findFirst: vi.fn().mockResolvedValue({
            id: "user-1",
            email: "staff@example.com",
            roles: [{ name: STAFF }],
          }),
        };

        const result = await service.validateExistingUserRole("staff@example.com", STAFF);
        expect(result).toBe(true);
      });
    });
  });

  describe("isExistingUser", () => {
    it("checks email identity case-insensitively", async () => {
      mockDatabaseService.user = {
        findUnique: vi.fn(),
        findFirst: vi.fn().mockResolvedValue({ id: "user-1" }),
      };

      await expect(service.isExistingUser(" Existing@Example.com ")).resolves.toBe(true);
      expect(mockDatabaseService.user.findFirst).toHaveBeenCalledWith({
        where: {
          email: {
            equals: "Existing@Example.com",
            mode: "insensitive",
          },
        },
        select: { id: true },
      });
    });
  });

  describe("claimGuestBookingsForUser", () => {
    it("claims matching guest bookings only after email verification", async () => {
      mockDatabaseService.user = {
        findUnique: vi.fn().mockResolvedValue({
          email: "Guest@Example.com",
          emailVerified: true,
        }),
      };
      mockDatabaseService.$executeRaw = vi.fn().mockResolvedValue(2);

      await service.claimGuestBookingsForUser("user-1");

      expect(mockDatabaseService.$executeRaw).toHaveBeenCalledOnce();
    });

    it("does not claim bookings for an unverified account", async () => {
      mockDatabaseService.user = {
        findUnique: vi.fn().mockResolvedValue({
          email: "guest@example.com",
          emailVerified: false,
        }),
      };
      mockDatabaseService.$executeRaw = vi.fn();

      await service.claimGuestBookingsForUser("user-1");

      expect(mockDatabaseService.$executeRaw).not.toHaveBeenCalled();
    });
  });

  describe("assignRoleToNewUser", () => {
    beforeEach(async () => {
      await setupTestModule();

      mockDatabaseService.$queryRaw = vi.fn().mockResolvedValue([{ id: "user-1" }]);
      mockDatabaseService.$transaction = vi.fn(async (callback) => callback(mockDatabaseService));
      mockDatabaseService.user = {
        findUnique: vi.fn(),
        update: vi.fn(),
      };
      mockRoleAssignmentTransaction();
    });

    it("should grant user role if missing (grantable)", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [],
      });
      mockDatabaseService.user.update.mockResolvedValue({});

      await service.assignRoleToNewUser("user-1", USER);

      expect(mockDatabaseService.user.update).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: { roles: { connect: { name: USER } } },
      });
    });

    it("should grant fleetOwner role if missing (grantable)", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [],
      });
      mockDatabaseService.user.update.mockResolvedValue({});

      await service.assignRoleToNewUser("user-1", FLEET_OWNER);

      expect(mockDatabaseService.user.update).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: { roles: { connect: { name: FLEET_OWNER } } },
      });
    });

    it("should not grant role if user already has it", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [{ name: USER }],
      });

      await service.assignRoleToNewUser("user-1", USER);

      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
    });

    it("should throw for admin role (protected roles cannot be assigned to new users)", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [],
      });

      await expectProblemDetail(service.assignRoleToNewUser("user-1", ADMIN), {
        errorClass: AuthUnauthorizedException,
        errorCode: AuthErrorCode.AUTH_PROTECTED_ROLE_ASSIGNMENT_DENIED,
        title: "Protected Role Assignment Denied",
        detail: 'Protected role "admin" cannot be assigned to new users',
      });
    });

    it("should throw for staff role (protected roles cannot be assigned to new users)", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [],
      });

      await expectProblemDetail(service.assignRoleToNewUser("user-1", STAFF), {
        errorClass: AuthUnauthorizedException,
        errorCode: AuthErrorCode.AUTH_PROTECTED_ROLE_ASSIGNMENT_DENIED,
        title: "Protected Role Assignment Denied",
        detail: 'Protected role "staff" cannot be assigned to new users',
      });
    });
  });

  describe("referral signup attribution", () => {
    beforeEach(async () => {
      await setupTestModule();

      mockReferralProgramService.getActiveProgram.mockResolvedValue({
        id: "default",
        status: "ACTIVE",
      });
      mockReferralProgramService.getActiveProgramForTransaction.mockResolvedValue({
        id: "default",
        status: "ACTIVE",
      });
      mockDatabaseService.user = {
        findUnique: vi.fn(),
        update: vi.fn(),
      };
      mockDatabaseService.referralAttribution = {
        create: vi.fn(),
      };
      mockDatabaseService.pendingReferralSignup = {
        delete: vi.fn(),
        deleteMany: vi.fn(),
        createMany: vi.fn(),
        findUnique: vi.fn(),
      };
      mockDatabaseService.$transaction = vi.fn(async (callback) =>
        callback({
          user: mockDatabaseService.user,
          referralAttribution: mockDatabaseService.referralAttribution,
          pendingReferralSignup: mockDatabaseService.pendingReferralSignup,
        }),
      );
    });

    it("validates referral code and normalizes code casing", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "referrer-1",
        email: "referrer@example.com",
        referralCode: "FLOWREF1",
      });

      const result = await service.validateReferralCodeForSignup(
        " flowref1 ",
        "new-user@example.com",
      );

      expect(mockDatabaseService.user.findUnique).toHaveBeenCalledWith({
        where: { referralCode: "FLOWREF1" },
        select: { id: true, email: true, referralCode: true },
      });
      expect(result).toEqual({
        referrerUserId: "referrer-1",
        referralCode: "FLOWREF1",
      });
    });

    it("rejects blank, invalid, and self-referral codes", async () => {
      await expect(service.validateReferralCodeForSignup("   ", "new@example.com")).resolves.toBe(
        null,
      );
      expect(mockReferralProgramService.getActiveProgram).not.toHaveBeenCalled();
      expect(mockDatabaseService.user.findUnique).not.toHaveBeenCalled();

      mockDatabaseService.user.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.validateReferralCodeForSignup("MISSING1", "new@example.com"),
      ).resolves.toBe(null);

      mockDatabaseService.user.findUnique.mockResolvedValueOnce({
        id: "referrer-1",
        email: "same@example.com",
        referralCode: "SELFREF1",
      });
      await expect(
        service.validateReferralCodeForSignup("SELFREF1", "same@example.com"),
      ).resolves.toBe(null);
    });

    it("assigns a new referral code to a newly created user", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({ referralCode: null });
      mockDatabaseService.user.update.mockResolvedValue({});

      const referralCode = await service.assignReferralCodeToNewUser("user-1");

      expect(referralCode).toMatch(/^[A-Z2-9]{8}$/);
      expect(mockDatabaseService.user.update).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: { referralCode },
      });
    });

    it("keeps an existing referral code unchanged", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({ referralCode: "EXIST123" });

      const referralCode = await service.assignReferralCodeToNewUser("user-1");

      expect(referralCode).toBe("EXIST123");
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
    });

    it("throws an auth exception when referral code generation exhausts retries", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({ referralCode: null });
      mockDatabaseService.user.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "test",
        }),
      );

      await expectProblemDetail(service.assignReferralCodeToNewUser("user-1"), {
        errorClass: AuthInternalServerException,
        errorCode: AuthErrorCode.AUTH_REFERRAL_CODE_GENERATION_FAILED,
        title: "Referral Code Generation Failed",
        detail: "Failed to generate a unique referral code. Please try again.",
      });
      expect(mockDatabaseService.user.update).toHaveBeenCalledTimes(5);
    });

    it("persists pending referral attribution using a normalized email", async () => {
      const expiresAt = new Date(Date.now() + 600_000);

      await service.savePendingReferralForSignup(
        " New-User@Example.com ",
        {
          referrerUserId: "referrer-1",
          referralCode: "FLOWREF1",
        },
        expiresAt,
      );

      expect(mockDatabaseService.pendingReferralSignup?.deleteMany).toHaveBeenCalledWith({
        where: { expiresAt: { lte: expect.any(Date) } },
      });
      expect(mockDatabaseService.pendingReferralSignup?.createMany).toHaveBeenCalledWith({
        data: {
          email: "new-user@example.com",
          referrerUserId: "referrer-1",
          referralCode: "FLOWREF1",
          expiresAt,
        },
        skipDuplicates: true,
      });
    });

    it("atomically consumes pending referral attribution after OTP authentication", async () => {
      const capturedAt = new Date(Date.now() - 60_000);
      const expiresAt = new Date(Date.now() + 600_000);
      mockDatabaseService.pendingReferralSignup?.findUnique.mockResolvedValue({
        email: "new-user@example.com",
        referrerUserId: "referrer-1",
        referralCode: "FLOWREF1",
        expiresAt,
        updatedAt: capturedAt,
      });
      mockDatabaseService.pendingReferralSignup?.deleteMany.mockResolvedValue({ count: 1 });
      mockDatabaseService.user.findUnique.mockResolvedValue({
        createdAt: new Date(capturedAt.getTime() + 30_000),
        referredByUserId: null,
        referralAttribution: null,
      });

      await service.assignPendingReferralToNewUser("user-1", "New-User@Example.com", "flowref1");

      expect(mockDatabaseService.pendingReferralSignup?.deleteMany).toHaveBeenCalledWith({
        where: {
          email: "new-user@example.com",
          referrerUserId: "referrer-1",
          referralCode: "FLOWREF1",
          expiresAt,
          updatedAt: capturedAt,
        },
      });
      expect(mockDatabaseService.user.update).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: {
          referredByUserId: "referrer-1",
          referralAttributionSource: "LINK",
          referralSignupAt: expect.any(Date),
        },
      });
      expect(mockDatabaseService.referralAttribution.create).toHaveBeenCalledWith({
        data: {
          refereeUserId: "user-1",
          referrerUserId: "referrer-1",
          referralCode: "FLOWREF1",
          source: "LINK",
        },
      });
    });

    it("does not consume stale attribution after a concurrent OTP resend", async () => {
      const capturedAt = new Date(Date.now() - 60_000);
      mockDatabaseService.pendingReferralSignup?.findUnique.mockResolvedValue({
        email: "new-user@example.com",
        referrerUserId: "old-referrer",
        referralCode: "OLDREF01",
        expiresAt: new Date(Date.now() + 540_000),
        updatedAt: capturedAt,
      });
      mockDatabaseService.pendingReferralSignup?.deleteMany.mockResolvedValue({ count: 0 });

      await service.assignPendingReferralToNewUser("user-1", "new-user@example.com", "OLDREF01");

      expect(mockDatabaseService.user.findUnique).not.toHaveBeenCalled();
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
      expect(mockDatabaseService.referralAttribution.create).not.toHaveBeenCalled();
      expect(mockReferralProgramService.getActiveProgramForTransaction).not.toHaveBeenCalled();
    });

    it("rejects pending attribution that does not match the code used during OTP sign-in", async () => {
      mockDatabaseService.pendingReferralSignup?.findUnique.mockResolvedValue({
        email: "new-user@example.com",
        referrerUserId: "attacker-referrer",
        referralCode: "ATTACK01",
        expiresAt: new Date(Date.now() + 600_000),
        updatedAt: new Date(Date.now() - 60_000),
      });
      mockDatabaseService.pendingReferralSignup?.deleteMany.mockResolvedValue({ count: 1 });

      await service.assignPendingReferralToNewUser("user-1", "new-user@example.com", "VICTIM01");

      expect(mockDatabaseService.user.findUnique).not.toHaveBeenCalled();
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
      expect(mockDatabaseService.referralAttribution.create).not.toHaveBeenCalled();
      expect(mockReferralProgramService.getActiveProgramForTransaction).not.toHaveBeenCalled();
    });

    it("discards expired pending referral attribution without assigning it", async () => {
      const expiresAt = new Date(Date.now() - 1);
      const capturedAt = new Date(Date.now() - 600_000);
      mockDatabaseService.pendingReferralSignup?.findUnique.mockResolvedValue({
        email: "expired@example.com",
        referrerUserId: "referrer-1",
        referralCode: "FLOWREF1",
        expiresAt,
        updatedAt: capturedAt,
      });
      mockDatabaseService.pendingReferralSignup?.deleteMany.mockResolvedValue({ count: 1 });

      await service.assignPendingReferralToNewUser("user-1", "expired@example.com", "FLOWREF1");

      expect(mockDatabaseService.pendingReferralSignup?.deleteMany).toHaveBeenCalledWith({
        where: {
          email: "expired@example.com",
          referrerUserId: "referrer-1",
          referralCode: "FLOWREF1",
          expiresAt,
          updatedAt: capturedAt,
        },
      });
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
      expect(mockDatabaseService.referralAttribution.create).not.toHaveBeenCalled();
      expect(mockReferralProgramService.getActiveProgramForTransaction).not.toHaveBeenCalled();
    });

    it("reports programInactive and creates no relationship when the programme is missing", async () => {
      mockReferralProgramService.getActiveProgram.mockResolvedValue(null);
      mockReferralProgramService.getActiveProgramForTransaction.mockResolvedValue(null);

      await expect(
        service.validateReferralCodeForSignup("FLOWREF1", "new-user@example.com"),
      ).resolves.toEqual({ programInactive: true });
      expect(mockDatabaseService.user.findUnique).not.toHaveBeenCalled();

      mockDatabaseService.pendingReferralSignup?.findUnique.mockResolvedValue({
        email: "new-user@example.com",
        referrerUserId: "referrer-1",
        referralCode: "FLOWREF1",
        expiresAt: new Date(Date.now() + 600_000),
        updatedAt: new Date(Date.now() - 60_000),
      });
      mockDatabaseService.pendingReferralSignup?.deleteMany.mockResolvedValue({ count: 1 });
      mockDatabaseService.user.findUnique.mockResolvedValue({
        createdAt: new Date(),
        referredByUserId: null,
        referralAttribution: null,
      });
      await service.assignPendingReferralToNewUser("user-1", "new-user@example.com", "FLOWREF1");
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
      expect(mockDatabaseService.referralAttribution.create).not.toHaveBeenCalled();
    });

    it("discards planted attribution when the account predates referral capture", async () => {
      const capturedAt = new Date();
      mockDatabaseService.pendingReferralSignup?.findUnique.mockResolvedValue({
        email: "existing@example.com",
        referrerUserId: "referrer-1",
        referralCode: "FLOWREF1",
        expiresAt: new Date(Date.now() + 600_000),
        updatedAt: capturedAt,
      });
      mockDatabaseService.pendingReferralSignup?.deleteMany.mockResolvedValue({ count: 1 });
      mockDatabaseService.user.findUnique.mockResolvedValue({
        createdAt: new Date(capturedAt.getTime() - 60_000),
        referredByUserId: null,
        referralAttribution: null,
      });

      await service.assignPendingReferralToNewUser("user-1", "existing@example.com", "FLOWREF1");

      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
      expect(mockDatabaseService.referralAttribution.create).not.toHaveBeenCalled();
      expect(mockReferralProgramService.getActiveProgramForTransaction).not.toHaveBeenCalled();
    });

    it("does not fail sign-in when pending referral persistence fails", async () => {
      mockDatabaseService.$transaction?.mockRejectedValueOnce(new Error("database unavailable"));

      await expect(
        service.assignPendingReferralToNewUser("user-1", "new-user@example.com", "FLOWREF1"),
      ).resolves.toBeUndefined();
    });
  });

  describe("ensureUserHasRole", () => {
    beforeEach(async () => {
      await setupTestModule();

      mockDatabaseService.$queryRaw = vi.fn().mockResolvedValue([{ id: "user-1" }]);
      mockDatabaseService.$transaction = vi.fn(async (callback) => callback(mockDatabaseService));
      mockDatabaseService.user = {
        findUnique: vi.fn(),
        update: vi.fn(),
      };
      mockRoleAssignmentTransaction();
    });

    it("should throw error if user not found", async () => {
      mockDatabaseService.$queryRaw?.mockResolvedValue([]);

      await expectProblemDetail(service.ensureUserHasRole("nonexistent", USER), {
        errorClass: AuthNotFoundException,
        errorCode: AuthErrorCode.AUTH_USER_NOT_FOUND_FOR_ROLE_ASSIGNMENT,
        title: "User Not Found For Role Assignment",
        detail: "User not found for role assignment",
      });

      expect(mockDatabaseService.$transaction).toHaveBeenCalledOnce();
      expect(mockDatabaseService.user.findUnique).not.toHaveBeenCalled();
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
    });

    it("should grant role if user does not have it", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [],
      });
      mockDatabaseService.user.update.mockResolvedValue({});

      await service.ensureUserHasRole("user-1", USER);

      expect(mockDatabaseService.$transaction).toHaveBeenCalledOnce();
      expect(mockDatabaseService.$queryRaw).toHaveBeenCalledOnce();
      expect(mockDatabaseService.user.update).toHaveBeenCalledWith({
        where: { id: "user-1" },
        data: { roles: { connect: { name: USER } } },
      });
    });

    it("should not update if user already has role", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [{ name: USER }],
      });

      await service.ensureUserHasRole("user-1", USER);

      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
    });

    it("rejects assigning fleetOwner to a staff user", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "staff-1",
        roles: [{ name: STAFF }],
      });

      await expectProblemDetail(service.ensureUserHasRole("staff-1", FLEET_OWNER), {
        errorClass: AuthRoleAssignmentConflictException,
        errorCode: AuthErrorCode.AUTH_ROLE_ASSIGNMENT_CONFLICT,
        title: "Role Assignment Conflict",
        detail: 'Cannot combine role "fleetOwner" with staff access',
      });
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
    });

    it("rejects assigning staff to a fleet owner", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [{ name: FLEET_OWNER }],
      });

      await expectProblemDetail(service.ensureUserHasRole("user-1", STAFF), {
        errorClass: AuthRoleAssignmentConflictException,
        errorCode: AuthErrorCode.AUTH_ROLE_ASSIGNMENT_CONFLICT,
        title: "Role Assignment Conflict",
        detail: 'Cannot combine role "staff" with staff access',
      });
      expect(mockDatabaseService.user.update).not.toHaveBeenCalled();
    });
  });

  describe("verifyUserHasRole", () => {
    beforeEach(async () => {
      await setupTestModule();

      mockDatabaseService.user = {
        findUnique: vi.fn(),
      };
    });

    it("should not throw if user has the role", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [{ name: ADMIN }],
      });

      await expect(service.verifyUserHasRole("user-1", ADMIN)).resolves.not.toThrow();
    });

    it("should throw AuthUnauthorizedException if user does not have the role", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [{ name: USER }],
      });

      await expectProblemDetail(service.verifyUserHasRole("user-1", ADMIN), {
        errorClass: AuthUnauthorizedException,
        errorCode: AuthErrorCode.AUTH_ROLE_REQUIREMENT_FAILED,
        title: "Role Requirement Failed",
        detail: "User does not have required role: admin",
      });
    });

    it("should throw AuthUnauthorizedException if user not found", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue(null);

      await expectProblemDetail(service.verifyUserHasRole("nonexistent", ADMIN), {
        errorClass: AuthUnauthorizedException,
        errorCode: AuthErrorCode.AUTH_ROLE_REQUIREMENT_FAILED,
        title: "Role Requirement Failed",
        detail: "User does not have required role: admin",
      });
    });

    it("should throw with descriptive message", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [],
      });

      await expectProblemDetail(service.verifyUserHasRole("user-1", ADMIN), {
        errorClass: AuthUnauthorizedException,
        errorCode: AuthErrorCode.AUTH_ROLE_REQUIREMENT_FAILED,
        title: "Role Requirement Failed",
        detail: "User does not have required role: admin",
      });
    });
  });

  describe("getUserRoles", () => {
    beforeEach(async () => {
      await setupTestModule();

      mockDatabaseService.user = {
        findUnique: vi.fn(),
      };
    });

    it("should return null if user not found", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue(null);

      const roles = await service.getUserRoles("nonexistent");

      expect(roles).toBeNull();
    });

    it("should return user roles", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        roles: [{ name: USER }, { name: ADMIN }],
      });

      const roles = await service.getUserRoles("user-1");

      expect(roles).toEqual([USER, ADMIN]);
    });

    it("should return empty array if user has no roles", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "user-1",
        staffRevokedAt: null,
        roles: [],
      });

      const roles = await service.getUserRoles("user-1");

      expect(roles).toEqual([]);
    });

    it("should return null when backing session row no longer exists", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "staff-1",
        roles: [{ name: USER }],
        sessions: [],
      });

      const roles = await service.getUserRoles("staff-1", "deleted-session-id");

      expect(roles).toBeNull();
      expect(mockDatabaseService.user.findUnique).toHaveBeenCalledWith({
        where: { id: "staff-1" },
        include: {
          roles: { select: { name: true } },
          sessions: {
            where: { id: "deleted-session-id" },
            select: { id: true },
            take: 1,
          },
        },
      });
    });

    it("should return roles when backing session row exists", async () => {
      mockDatabaseService.user.findUnique.mockResolvedValue({
        id: "staff-1",
        roles: [{ name: USER }],
        sessions: [{ id: "active-session-id" }],
      });

      const roles = await service.getUserRoles("staff-1", "active-session-id");

      expect(roles).toEqual([USER]);
    });
  });

  describe("reviewerAuth configuration", () => {
    it("omits reviewerAuth when APP_REVIEW_EMAIL and APP_REVIEW_OTP are unset", () => {
      const options = vi.mocked(createAuth).mock.calls.at(-1)?.[0];
      expect(options).toBeDefined();
      expect(options).not.toHaveProperty("reviewerAuth");
    });

    it("passes reviewerAuth to createAuth when both APP_REVIEW_EMAIL and APP_REVIEW_OTP are set", async () => {
      vi.mocked(createAuth).mockClear();
      await setupTestModule({
        APP_REVIEW_EMAIL: "reviewer@tripdly.com",
        APP_REVIEW_OTP: "042917",
      });

      expect(createAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          reviewerAuth: {
            email: "reviewer@tripdly.com",
            otp: "042917",
          },
        }),
      );
    });
  });

  describe("getUserRolesByEmail", () => {
    beforeEach(() => {
      mockDatabaseService.user = {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
      };
    });

    it("returns an empty array when no user exists for the email", async () => {
      mockDatabaseService.user?.findFirst?.mockResolvedValue(null);

      await expect(service.getUserRolesByEmail("missing@example.com")).resolves.toEqual([]);
    });

    it("returns stored roles using case-insensitive trimmed email lookup", async () => {
      mockDatabaseService.user?.findFirst?.mockResolvedValue({
        roles: [{ name: USER }, { name: ADMIN }],
      });

      await expect(service.getUserRolesByEmail("  Reviewer@Example.com  ")).resolves.toEqual([
        USER,
        ADMIN,
      ]);
      expect(mockDatabaseService.user?.findFirst).toHaveBeenCalledWith({
        where: {
          email: {
            equals: "Reviewer@Example.com",
            mode: "insensitive",
          },
        },
        select: { roles: { select: { name: true } } },
      });
    });
  });
});
