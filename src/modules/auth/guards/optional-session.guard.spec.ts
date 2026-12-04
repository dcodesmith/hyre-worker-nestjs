import { ExecutionContext } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { AuthErrorCode, AuthUnauthorizedException } from "../auth.error";
import type { RoleName } from "../auth.interface";
import { AuthService } from "../auth.service";
import { OptionalSessionGuard } from "./optional-session.guard";
import { AUTH_SESSION_KEY } from "./session.guard";

describe("OptionalSessionGuard", () => {
  let guard: OptionalSessionGuard;
  let mockGetSession: ReturnType<typeof vi.fn>;
  let mockGetUserRoles: ReturnType<typeof vi.fn>;

  const mockSession = {
    user: {
      id: "user-123",
      email: "test@example.com",
      name: "Test User",
      emailVerified: true,
      image: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    session: {
      id: "session-123",
      userId: "user-123",
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      token: "token-123",
      createdAt: new Date(),
      updatedAt: new Date(),
      ipAddress: "127.0.0.1",
      userAgent: "test-agent",
    },
  };

  const mockRoles: RoleName[] = ["user"];

  const createMockAuthService = (isInitialized: boolean) => {
    mockGetSession = vi.fn();
    mockGetUserRoles = vi.fn().mockResolvedValue(mockRoles);
    return {
      isInitialized,
      auth: {
        api: {
          getSession: mockGetSession,
        },
      },
      getUserRoles: mockGetUserRoles,
    };
  };

  const createMockExecutionContext = (headers: Record<string, string> = {}) => {
    const mockRequest = { headers, [AUTH_SESSION_KEY]: undefined };
    return {
      switchToHttp: () => ({
        getRequest: () => mockRequest,
      }),
      getRequest: () => mockRequest,
    } as unknown as ExecutionContext & { getRequest: () => typeof mockRequest };
  };

  const setupTestModule = async (isInitialized: boolean) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OptionalSessionGuard,
        { provide: AuthService, useValue: createMockAuthService(isInitialized) },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    guard = module.get<OptionalSessionGuard>(OptionalSessionGuard);
  };

  const expectProblemDetail = async (
    promise: Promise<unknown>,
    detail: string,
    errorCode?: string,
  ) => {
    await expect(promise).rejects.toMatchObject({
      response: expect.objectContaining({
        detail,
        ...(errorCode && { errorCode }),
      }),
    });
  };

  describe("when auth is initialized", () => {
    beforeEach(async () => {
      await setupTestModule(true);
    });
    describe("without auth credentials (intentional guest)", () => {
      it("should allow through as guest when no credentials provided", async () => {
        const context = createMockExecutionContext(); // No headers

        const result = await guard.canActivate(context);

        expect(result).toBe(true);
        expect(mockGetSession).not.toHaveBeenCalled(); // No need to call getSession
        expect(mockGetUserRoles).not.toHaveBeenCalled();
        expect(context.getRequest()[AUTH_SESSION_KEY]).toBeUndefined();
      });

      it("should allow through as guest when only non-auth headers provided", async () => {
        const context = createMockExecutionContext({
          "content-type": "application/json",
          accept: "application/json",
        });

        const result = await guard.canActivate(context);

        expect(result).toBe(true);
        expect(mockGetSession).not.toHaveBeenCalled();
        expect(context.getRequest()[AUTH_SESSION_KEY]).toBeUndefined();
      });
    });

    describe("with auth credentials", () => {
      it("should attach session with roles when valid session exists (cookie auth - dev)", async () => {
        mockGetSession.mockResolvedValueOnce(mockSession);
        const context = createMockExecutionContext({
          cookie: "session_token=token-123",
        });

        const result = await guard.canActivate(context);

        expect(result).toBe(true);
        expect(mockGetSession).toHaveBeenCalled();
        expect(mockGetUserRoles).toHaveBeenCalledWith("user-123", mockSession.session.createdAt);
        expect(context.getRequest()[AUTH_SESSION_KEY]).toEqual({
          user: { ...mockSession.user, roles: mockRoles },
          session: mockSession.session,
        });
      });

      it("should attach session with roles when valid session exists (cookie auth - prod with __Host- prefix)", async () => {
        mockGetSession.mockResolvedValueOnce(mockSession);
        const context = createMockExecutionContext({
          cookie: "__Host-session_token=token-123",
        });

        const result = await guard.canActivate(context);

        expect(result).toBe(true);
        expect(mockGetSession).toHaveBeenCalled();
        expect(mockGetUserRoles).toHaveBeenCalledWith("user-123", mockSession.session.createdAt);
        expect(context.getRequest()[AUTH_SESSION_KEY]).toEqual({
          user: { ...mockSession.user, roles: mockRoles },
          session: mockSession.session,
        });
      });

      it("should attach session with roles when valid session exists (bearer token)", async () => {
        mockGetSession.mockResolvedValueOnce(mockSession);
        const context = createMockExecutionContext({
          authorization: "Bearer some-token",
        });

        const result = await guard.canActivate(context);

        expect(result).toBe(true);
        expect(mockGetSession).toHaveBeenCalled();
        expect(mockGetUserRoles).toHaveBeenCalledWith("user-123", mockSession.session.createdAt);
        expect(context.getRequest()[AUTH_SESSION_KEY]).toEqual({
          user: { ...mockSession.user, roles: mockRoles },
          session: mockSession.session,
        });
      });

      it("should throw AuthUnauthorizedException when credentials provided but session is null", async () => {
        // User has a cookie but session is expired/invalid (getSession returns null)
        mockGetSession.mockResolvedValueOnce(null);
        const context = createMockExecutionContext({
          cookie: "session_token=expired-token",
        });

        const resultPromise = guard.canActivate(context);
        await expect(resultPromise).rejects.toThrow(AuthUnauthorizedException);
        await expectProblemDetail(
          resultPromise,
          "Your session has expired or is invalid. Please log in again.",
          AuthErrorCode.AUTH_INVALID_OR_EXPIRED_SESSION,
        );

        expect(mockGetSession).toHaveBeenCalled();
        expect(mockGetUserRoles).not.toHaveBeenCalled();
      });

      it("should propagate error when getSession throws", async () => {
        // Network error or auth service error
        mockGetSession.mockRejectedValueOnce(new Error("Auth service unavailable"));
        const context = createMockExecutionContext({
          authorization: "Bearer some-token",
        });

        await expect(guard.canActivate(context)).rejects.toThrow("Auth service unavailable");

        expect(mockGetSession).toHaveBeenCalled();
        expect(context.getRequest()[AUTH_SESSION_KEY]).toBeUndefined();
      });

      it("should propagate error when getUserRoles fails (not silently downgrade to guest)", async () => {
        // Scenario: User has valid session, but getUserRoles fails (e.g., transient DB error)
        // Expected: Error propagates instead of silently treating user as guest
        mockGetSession.mockResolvedValueOnce(mockSession);
        mockGetUserRoles.mockRejectedValueOnce(new Error("Database connection failed"));
        const context = createMockExecutionContext({
          cookie: "session_token=token-123",
        });

        await expect(guard.canActivate(context)).rejects.toThrow("Database connection failed");

        expect(mockGetSession).toHaveBeenCalled();
        expect(mockGetUserRoles).toHaveBeenCalledWith("user-123", mockSession.session.createdAt);
        expect(context.getRequest()[AUTH_SESSION_KEY]).toBeUndefined();
      });

      it("should throw AuthUnauthorizedException when cached session user no longer exists", async () => {
        mockGetSession.mockResolvedValueOnce(mockSession);
        mockGetUserRoles.mockResolvedValueOnce(null);
        const context = createMockExecutionContext({
          cookie: "session_token=token-123",
        });

        await expect(guard.canActivate(context)).rejects.toThrow(AuthUnauthorizedException);
        expect(context.getRequest()[AUTH_SESSION_KEY]).toBeUndefined();
      });
    });
  });

  describe("when auth is not initialized", () => {
    beforeEach(async () => {
      await setupTestModule(false);
    });

    it("should allow through as guest when auth service not initialized", async () => {
      const context = createMockExecutionContext({
        cookie: "session_token=token-123",
      });

      const result = await guard.canActivate(context);

      expect(result).toBe(true);
      expect(mockGetSession).not.toHaveBeenCalled();
      expect(context.getRequest()[AUTH_SESSION_KEY]).toBeUndefined();
    });
  });
});
