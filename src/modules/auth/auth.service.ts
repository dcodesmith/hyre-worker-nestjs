import { randomInt } from "node:crypto";
import { Injectable, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ReferralAttributionSource } from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";
import { maskEmail } from "../../shared/helper";
import {
  DatabaseService,
  isUniqueConstraintError,
  lockUserRow,
} from "../database/database.service";
import { ReferralProgramService } from "../referral/referral-program.service";
import { type Auth, createAuth, type ReferralSignupValidation } from "./auth.config";
import {
  ADMIN,
  FLEET_OWNER,
  GRANTABLE_ROLES,
  hasStaffRoleConflict,
  MOBILE,
  PROTECTED_ROLES,
  STAFF,
  USER,
} from "./auth.const";
import {
  AuthErrorCode,
  AuthInternalServerException,
  AuthNotFoundException,
  AuthRoleAssignmentConflictException,
  AuthServiceUnavailableException,
  AuthUnauthorizedException,
} from "./auth.error";
import type { RoleName, ValidateRoleForClientParams } from "./auth.interface";
import { AuthEmailService } from "./auth-email.service";
import { getDevLanOriginPatterns, isOriginAllowed } from "./origin-pattern";

const REFERRAL_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const REFERRAL_CODE_LENGTH = 8;
const REFERRAL_CODE_GENERATION_ATTEMPTS = 5;

@Injectable()
export class AuthService implements OnModuleInit {
  private _auth: Auth | null = null;
  private corsOrigins: string[] = [];
  private trustedOrigins: string[] = [];

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly configService: ConfigService<EnvConfig>,
    private readonly authEmailService: AuthEmailService,
    private readonly referralProgramService: ReferralProgramService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(AuthService.name);
  }

  edgeClientSecret(): string | undefined {
    return this.configService.get("EDGE_CLIENT_SECRET", { infer: true });
  }

  onModuleInit() {
    const sessionSecret = this.configService.get("SESSION_SECRET", { infer: true });
    const authBaseUrl = this.configService.get("AUTH_BASE_URL", { infer: true });
    const nodeEnv = this.configService.get("NODE_ENV", { infer: true });
    this.loadOrigins(authBaseUrl);
    const trustedOrigins = this.trustedOrigins;

    if (nodeEnv === "development") {
      const devOrigins = getDevLanOriginPatterns(nodeEnv);
      this.logger.info(
        { devOrigins },
        "Trusting LAN origins for local development (NODE_ENV=development)",
      );
    }

    const localWebOrigins = this.developmentLocalWebOrigins();
    if (localWebOrigins.length > 0) {
      this.logger.info(
        { localWebOrigins },
        "Trusting LOCAL_WEB_ORIGINS for the development API (APP_ENV=development)",
      );
    }

    const appReviewEmail = this.configService.get("APP_REVIEW_EMAIL", { infer: true });
    const appReviewOtp = this.configService.get("APP_REVIEW_OTP", { infer: true });
    const reviewerAuth =
      appReviewEmail && appReviewOtp ? { email: appReviewEmail, otp: appReviewOtp } : undefined;

    if (reviewerAuth) {
      this.logger.info(
        { reviewerEmail: maskEmail(reviewerAuth.email) },
        "Static review OTP enabled for configured app-review account",
      );
    }

    this._auth = createAuth({
      prisma: this.databaseService,
      sessionSecret,
      authBaseUrl,
      trustedOrigins,
      secureCookies: nodeEnv !== "development",
      enableRateLimit: nodeEnv !== "test",
      sendOTPEmail: this.authEmailService.sendOTPEmail.bind(this.authEmailService),
      ...(reviewerAuth ? { reviewerAuth } : {}),
      roleValidation: {
        validateRoleForClient: this.validateRoleForClient.bind(this),
        validateExistingUserRole: this.validateExistingUserRole.bind(this),
        getUserRolesByEmail: this.getUserRolesByEmail.bind(this),
        isExistingUser: this.isExistingUser.bind(this),
        assignRoleToNewUser: this.assignRoleToNewUser.bind(this),
        assignReferralCodeToNewUser: this.assignReferralCodeToNewUser.bind(this),
        validateReferralCodeForSignup: this.validateReferralCodeForSignup.bind(this),
        savePendingReferralForSignup: this.savePendingReferralForSignup.bind(this),
        assignPendingReferralToNewUser: this.assignPendingReferralToNewUser.bind(this),
        getUserRoles: this.getUserRoles.bind(this),
        claimGuestBookingsForUser: this.claimGuestBookingsForUser.bind(this),
      },
    });

    this.logger.info("Auth service initialized successfully");
  }

  /**
   * Origins trusted by Better Auth and client-role checks.
   * Includes LOCAL_WEB_ORIGINS only when APP_ENV is development.
   */
  getTrustedOriginPatterns(): readonly string[] {
    this.ensureOrigins();
    return this.trustedOrigins;
  }

  /**
   * Origins allowed by browser CORS. Does not include LOCAL_WEB_ORIGINS.
   */
  getCorsOriginPatterns(): readonly string[] {
    this.ensureOrigins();
    return this.corsOrigins;
  }

  /**
   * Ensures Better Auth trusts the same origin as `AUTH_BASE_URL` (e.g. LAN dev
   * `http://192.168.x.x:3000`) without duplicating it in `TRUSTED_ORIGINS`.
   */
  private mergeTrustedOriginsWithAuthBase(trustedOrigins: string[], authBaseUrl: string): string[] {
    let authOrigin: string;
    try {
      authOrigin = new URL(authBaseUrl).origin;
    } catch {
      return trustedOrigins;
    }

    const hasAuthOrigin = trustedOrigins.some((entry) => {
      try {
        return new URL(entry).origin === authOrigin;
      } catch {
        return entry === authOrigin;
      }
    });

    if (hasAuthOrigin) {
      return trustedOrigins;
    }

    return [...trustedOrigins, authOrigin];
  }

  private ensureOrigins(): void {
    if (this.corsOrigins.length > 0 && this.trustedOrigins.length > 0) return;
    const authBaseUrl = this.configService.get("AUTH_BASE_URL", { infer: true });
    this.loadOrigins(authBaseUrl);
  }

  private loadOrigins(authBaseUrl: string): void {
    this.corsOrigins = this.buildCorsOrigins(authBaseUrl);
    this.trustedOrigins = [...new Set([...this.corsOrigins, ...this.developmentLocalWebOrigins()])];
  }

  private developmentLocalWebOrigins(): readonly string[] {
    if (this.configService.get("APP_ENV", { infer: true }) !== "development") return [];
    return this.configService.get("LOCAL_WEB_ORIGINS", { infer: true }) ?? [];
  }

  private buildCorsOrigins(authBaseUrl: string): string[] {
    const trustedOriginsFromEnv = this.configService.get("TRUSTED_ORIGINS", { infer: true });
    const nodeEnv = this.configService.get("NODE_ENV", { infer: true });
    const mergedOrigins = this.mergeTrustedOriginsWithAuthBase(trustedOriginsFromEnv, authBaseUrl);
    return [...mergedOrigins, ...getDevLanOriginPatterns(nodeEnv)];
  }

  get auth(): Auth {
    return this.getAuthOrThrow();
  }

  get isInitialized(): boolean {
    return this._auth !== null;
  }

  /**
   * Ensures Better Auth instance has been initialized.
   */
  private getAuthOrThrow(): Auth {
    if (!this._auth) {
      throw new AuthServiceUnavailableException(
        AuthErrorCode.AUTH_SERVICE_NOT_CONFIGURED,
        "Authentication service is not configured. Contact support.",
        "Authentication Service Not Configured",
      );
    }
    return this._auth;
  }

  /**
   * Validates that a role is allowed for the given client type and origin.
   *
   * SECURITY NOTE: This method only controls which roles can be REQUESTED from
   * a given entry point. It does NOT grant authorization. Protected roles (admin, staff)
   * still require the user to already have the role in the database - this is enforced
   * by validateExistingUserRole() in the before hook.
   *
   * Rules:
   * - Mobile clients can only request "user" role
   * - Web clients must have an Origin header from a trusted origin
   * - APP_ENV=development also trusts exact LOCAL_WEB_ORIGINS
   * - Web clients accessing /admin/* can request "admin" or "staff"
   * - Web clients accessing /fleet-owner/* can request "fleetOwner"
   * - Web clients accessing /auth (default) can only request "user"
   */
  validateRoleForClient({
    role,
    origin,
    clientType,
    referer,
  }: ValidateRoleForClientParams): boolean {
    if (clientType === MOBILE) {
      return role === USER;
    }

    // Web app: must have Origin header from a trusted source
    if (!origin) {
      // No origin and not mobile = reject for security
      return false;
    }

    // Validate origin is in the trusted origins list
    if (!this.isTrustedOrigin(origin)) {
      return false;
    }

    // Safely extract pathname from referer or origin
    const pathname = this.extractPathname(referer) || this.extractPathname(origin) || "";

    // Admin portal: admin and staff roles only
    // Enforce segment boundary: exact match or subtree with trailing slash
    if (pathname === "/admin" || pathname.startsWith("/admin/")) {
      return role === ADMIN || role === STAFF;
    }

    // Fleet owner portal: fleetOwner role only
    // Enforce segment boundary: exact match or subtree with trailing slash
    if (pathname === "/fleet-owner" || pathname.startsWith("/fleet-owner/")) {
      return role === FLEET_OWNER;
    }

    // Default public auth: user role only
    return role === USER;
  }

  /**
   * Safely extracts the pathname from a URL string.
   * Returns null if the URL is invalid or empty.
   *
   * SECURITY NOTE: This method normalizes path traversal sequences (e.g., /admin/../user)
   * to prevent bypassing pathname-based role validation.
   */
  private extractPathname(urlString: string | null | undefined): string | null {
    if (!urlString) {
      return null;
    }

    try {
      const url = new URL(urlString);
      return url.pathname;
    } catch {
      // Invalid URL - could be a path-only string or malformed
      // If it looks like a path (starts with /), normalize it using URL with a dummy base
      if (urlString.startsWith("/")) {
        try {
          // Use URL constructor with dummy base to normalize path traversal sequences
          const normalizedUrl = new URL(urlString, "http://localhost");
          return normalizedUrl.pathname;
        } catch {
          // If normalization fails, reject the path for security
          return null;
        }
      }
      return null;
    }
  }

  /**
   * Validates that the provided origin is in the trusted origins list.
   * Supports exact origins (protocol://host:port) and wildcard patterns
   * (e.g. `http://192.168.*.*:*` for LAN dev). Wildcard semantics match
   * Better Auth's `matchesOriginPattern` so this validator stays consistent
   * with the framework-level origin check.
   *
   * @param origin - The origin header value to validate
   * @returns true if the origin is trusted, false otherwise
   */
  private isTrustedOrigin(origin: string): boolean {
    return isOriginAllowed(origin, this.trustedOrigins);
  }

  /**
   * Validates that an existing user has the requested role.
   * For new users (not found), only allows grantable roles (user, fleetOwner).
   * Protected roles (admin, staff) require the user to already exist with that role.
   *
   * @param email - User's email address
   * @param role - Role being requested
   * @returns true if new user with grantable role, or existing user has the role
   */
  async validateExistingUserRole(email: string, role: RoleName): Promise<boolean> {
    const user = await this.databaseService.user.findFirst({
      where: {
        email: {
          equals: email.trim(),
          mode: "insensitive",
        },
      },
      include: { roles: { select: { name: true } } },
    });

    // New user - only allow grantable roles (user, fleetOwner)
    // Protected roles (admin, staff) require existing user with that role
    if (!user) {
      return (GRANTABLE_ROLES as readonly RoleName[]).includes(role);
    }

    // Existing user - must have the role
    return user.roles.some((r) => r.name === role);
  }

  async getUserRolesByEmail(email: string): Promise<RoleName[]> {
    const user = await this.databaseService.user.findFirst({
      where: {
        email: {
          equals: email.trim(),
          mode: "insensitive",
        },
      },
      select: { roles: { select: { name: true } } },
    });

    return user ? user.roles.map((r) => r.name as RoleName) : [];
  }

  async isExistingUser(email: string): Promise<boolean> {
    const user = await this.databaseService.user.findFirst({
      where: {
        email: {
          equals: email.trim(),
          mode: "insensitive",
        },
      },
      select: { id: true },
    });

    return Boolean(user);
  }

  async claimGuestBookingsForUser(userId: string): Promise<void> {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: { email: true, emailVerified: true },
    });
    if (!user?.emailVerified) {
      return;
    }

    try {
      const claimedCount = await this.databaseService.$executeRaw`
        UPDATE "Booking"
        SET
          "userId" = ${userId},
          "guestAccessTokenHash" = NULL,
          "guestAccessTokenExpiresAt" = NULL,
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "userId" IS NULL
          AND "deletedAt" IS NULL
          AND LOWER("guestUser"->>'email') = LOWER(${user.email})
      `;
      if (claimedCount > 0) {
        this.logger.info({ userId, claimedCount }, "Claimed guest bookings for verified user");
      }
    } catch (error) {
      this.logger.error(
        {
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to claim guest bookings after sign-in",
      );
    }
  }

  /**
   * Assigns a role to a newly created user (called from databaseHooks.user.create.after).
   * Only handles grantable roles since protected roles cannot be self-assigned.
   *
   * @param userId - User's ID
   * @param role - Role to assign
   * @throws UnauthorizedException if role is not grantable
   */
  async assignRoleToNewUser(userId: string, role: RoleName): Promise<void> {
    if ((GRANTABLE_ROLES as readonly RoleName[]).includes(role)) {
      // Grantable roles: auto-grant to new user
      await this.ensureUserHasRole(userId, role);
    } else if ((PROTECTED_ROLES as readonly RoleName[]).includes(role)) {
      // Protected roles cannot be assigned to new users
      // The before hook should prevent this, but this is a safety check
      throw new AuthUnauthorizedException(
        AuthErrorCode.AUTH_PROTECTED_ROLE_ASSIGNMENT_DENIED,
        `Protected role "${role}" cannot be assigned to new users`,
        "Protected Role Assignment Denied",
      );
    } else {
      throw new AuthUnauthorizedException(
        AuthErrorCode.AUTH_INVALID_ROLE,
        `Invalid role: ${role}`,
        "Invalid Role",
      );
    }
  }

  async assignReferralCodeToNewUser(userId: string): Promise<string> {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      select: { referralCode: true },
    });

    if (!user) {
      this.logger.warn({ userId }, "Cannot assign referral code: user not found");
      throw new AuthNotFoundException(
        AuthErrorCode.AUTH_USER_NOT_FOUND_FOR_ROLE_ASSIGNMENT,
        "User not found for referral code assignment",
        "User Not Found For Referral Code Assignment",
      );
    }

    if (user.referralCode) {
      return user.referralCode;
    }

    for (let attempt = 0; attempt < REFERRAL_CODE_GENERATION_ATTEMPTS; attempt += 1) {
      const referralCode = this.generateReferralCode();

      try {
        await this.databaseService.user.update({
          where: { id: userId },
          data: { referralCode },
        });
        return referralCode;
      } catch (error) {
        if (!isUniqueConstraintError(error)) {
          throw error;
        }
      }
    }

    throw new AuthInternalServerException(
      AuthErrorCode.AUTH_REFERRAL_CODE_GENERATION_FAILED,
      "Failed to generate a unique referral code. Please try again.",
      "Referral Code Generation Failed",
    );
  }

  private generateReferralCode(): string {
    return Array.from({ length: REFERRAL_CODE_LENGTH }, () =>
      REFERRAL_CODE_ALPHABET.charAt(randomInt(REFERRAL_CODE_ALPHABET.length)),
    ).join("");
  }

  async validateReferralCodeForSignup(
    code: string,
    email: string,
  ): Promise<ReferralSignupValidation> {
    const normalizedCode = code.trim().toUpperCase();
    if (!normalizedCode) {
      return null;
    }

    if (!(await this.referralProgramService.getActiveProgram())) {
      return { programInactive: true };
    }

    const referrer = await this.databaseService.user.findUnique({
      where: { referralCode: normalizedCode },
      select: { id: true, email: true, referralCode: true },
    });

    if (!referrer?.referralCode) {
      return null;
    }

    if (email.trim().toLowerCase() === referrer.email.toLowerCase()) {
      return null;
    }

    return {
      referrerUserId: referrer.id,
      referralCode: referrer.referralCode,
    };
  }

  async savePendingReferralForSignup(
    email: string,
    attribution: { referrerUserId: string; referralCode: string },
    expiresAt: Date,
  ): Promise<void> {
    const normalizedEmail = email.trim().toLowerCase();
    const now = new Date();

    await this.databaseService.$transaction(async (tx) => {
      await tx.pendingReferralSignup.deleteMany({
        where: { expiresAt: { lte: now } },
      });
      await tx.pendingReferralSignup.createMany({
        data: {
          email: normalizedEmail,
          referrerUserId: attribution.referrerUserId,
          referralCode: attribution.referralCode,
          expiresAt,
        },
        skipDuplicates: true,
      });
    });
  }

  async assignPendingReferralToNewUser(
    userId: string,
    email: string,
    verifiedReferralCode: string | undefined,
  ): Promise<void> {
    try {
      await this.databaseService.$transaction(async (tx) => {
        const normalizedEmail = email.trim().toLowerCase();
        const pendingReferral = await tx.pendingReferralSignup.findUnique({
          where: { email: normalizedEmail },
        });
        if (!pendingReferral) {
          return;
        }

        const { count: consumedCount } = await tx.pendingReferralSignup.deleteMany({
          where: {
            email: normalizedEmail,
            referrerUserId: pendingReferral.referrerUserId,
            referralCode: pendingReferral.referralCode,
            expiresAt: pendingReferral.expiresAt,
            updatedAt: pendingReferral.updatedAt,
          },
        });
        if (consumedCount === 0) {
          return;
        }

        if (
          !verifiedReferralCode ||
          pendingReferral.referralCode !== verifiedReferralCode.trim().toUpperCase()
        ) {
          this.logger.warn({ userId }, "Discarded pending referral not claimed during OTP sign-in");
          return;
        }

        if (pendingReferral.expiresAt <= new Date()) {
          this.logger.info({ userId }, "Skipped expired pending referral attribution");
          return;
        }

        const user = await tx.user.findUnique({
          where: { id: userId },
          select: {
            createdAt: true,
            referredByUserId: true,
            referralAttribution: { select: { id: true } },
          },
        });
        if (
          !user ||
          user.createdAt.getTime() <= pendingReferral.updatedAt.getTime() ||
          user.referredByUserId ||
          user.referralAttribution
        ) {
          this.logger.warn({ userId }, "Discarded pending referral for an existing user");
          return;
        }

        if (!(await this.referralProgramService.getActiveProgramForTransaction(tx))) {
          this.logger.info(
            { userId },
            "Skipped referral attribution because programme is not active",
          );
          return;
        }

        await tx.user.update({
          where: { id: userId },
          data: {
            referredByUserId: pendingReferral.referrerUserId,
            referralAttributionSource: ReferralAttributionSource.LINK,
            referralSignupAt: new Date(),
          },
        });

        await tx.referralAttribution.create({
          data: {
            refereeUserId: userId,
            referrerUserId: pendingReferral.referrerUserId,
            referralCode: pendingReferral.referralCode,
            source: ReferralAttributionSource.LINK,
          },
        });
      });
    } catch (error) {
      this.logger.error(
        {
          userId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to assign pending referral after sign-in",
      );
    }
  }

  /**
   * Ensures a user has a specific role, granting it if missing.
   * Used for self-signup roles like "user" and "fleetOwner".
   *
   * @param userId - User's ID
   * @param role - Role to ensure
   */
  async ensureUserHasRole(userId: string, role: RoleName): Promise<void> {
    const assigned = await this.databaseService.$transaction(async (tx) => {
      const userExists = await lockUserRow(tx, userId);
      const user = userExists
        ? await tx.user.findUnique({
            where: { id: userId },
            include: { roles: { select: { name: true } } },
          })
        : null;

      if (!user) {
        this.logger.warn({ userId }, "Cannot assign role: user not found");
        throw new AuthNotFoundException(
          AuthErrorCode.AUTH_USER_NOT_FOUND_FOR_ROLE_ASSIGNMENT,
          "User not found for role assignment",
          "User Not Found For Role Assignment",
        );
      }

      const existingRoles = user.roles.map(({ name }) => name);
      if (hasStaffRoleConflict(existingRoles, role)) {
        throw new AuthRoleAssignmentConflictException(role);
      }
      if (existingRoles.includes(role)) {
        return false;
      }

      await tx.user.update({
        where: { id: userId },
        data: { roles: { connect: { name: role } } },
      });
      return true;
    });

    if (assigned) {
      this.logger.info({ userId, role }, "Assigned role to user");
    }
  }

  /**
   * Verifies that a user has a specific role.
   * Used for protected roles like "admin" and "staff" that cannot be self-assigned.
   *
   * @param userId - User's ID
   * @param role - Role to verify
   * @throws UnauthorizedException if user doesn't have the role
   */
  async verifyUserHasRole(userId: string, role: RoleName): Promise<void> {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      include: { roles: { select: { name: true } } },
    });

    const hasRole = user?.roles.some((r) => r.name === role) ?? false;

    if (!hasRole) {
      this.logger.warn({ userId, role }, "User does not have required role");
      throw new AuthUnauthorizedException(
        AuthErrorCode.AUTH_ROLE_REQUIREMENT_FAILED,
        `User does not have required role: ${role}`,
        "Role Requirement Failed",
      );
    }
  }

  /**
   * Gets all roles for a user.
   *
   * @param userId - User's ID
   * @param sessionId - Optional session ID to verify the backing session row still exists (guards against stale cookieCache after revocation/reinstatement)
   * @returns Array of role names, or null if user not found or session was revoked
   */
  async getUserRoles(userId: string, sessionId?: string): Promise<RoleName[] | null> {
    const user = await this.databaseService.user.findUnique({
      where: { id: userId },
      include: {
        roles: { select: { name: true } },
        ...(sessionId
          ? {
              sessions: {
                where: { id: sessionId },
                select: { id: true },
                take: 1,
              },
            }
          : {}),
      },
    });

    if (!user) {
      return null;
    }

    if (sessionId && (!user.sessions || user.sessions.length === 0)) {
      return null;
    }

    return user.roles.map((r) => r.name as RoleName);
  }
}
