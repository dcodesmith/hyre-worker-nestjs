import type { IncomingHttpHeaders } from "node:http";
import { All, Controller, Get, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { stampClientHeaders, withoutSessionClientContext } from "../../common/client-request";
import { AuthErrorCode, AuthUnauthorizedException } from "./auth.error";
import { AuthService } from "./auth.service";

/**
 * Converts Express IncomingHttpHeaders to a Headers object.
 * Normalizes string[] values to comma-separated strings and skips undefined values.
 */
function toHeaders(incomingHeaders: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incomingHeaders)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

@Controller()
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /**
   * Catch-all handler for Better Auth endpoints.
   * Routes all /api/auth/* requests to Better Auth.
   *
   * Note: We use @Res() here because Better Auth needs direct access
   * to the response object to handle cookies and headers.
   */
  @All("api/auth/*path")
  async handleAuthRequest(@Req() req: Request, @Res() res: Response): Promise<void> {
    stampClientHeaders(req.headers, this.authService.edgeClientSecret());
    const { toNodeHandler } = await import("better-auth/node");
    const handler = toNodeHandler(this.authService.auth);
    await handler(req, res);
  }

  /**
   * Get current session information.
   * Returns session data with user roles if authenticated, 401 if not.
   */
  @Get("auth/session")
  async getSession(
    @Req() req: Request,
  ): Promise<{ user: Record<string, unknown> & { roles: string[] }; session: unknown }> {
    const session = await this.authService.auth.api.getSession({
      headers: toHeaders(req.headers),
    });

    if (!session) {
      throw new AuthUnauthorizedException(
        AuthErrorCode.AUTH_NOT_AUTHENTICATED,
        "Not authenticated",
        "Not Authenticated",
      );
    }

    // Fetch user roles from database
    const roles = await this.authService.getUserRoles(session.user.id, session.session.createdAt);

    if (roles === null) {
      throw new AuthUnauthorizedException(
        AuthErrorCode.AUTH_NOT_AUTHENTICATED,
        "Not authenticated",
        "Not Authenticated",
      );
    }

    return withoutSessionClientContext({
      user: { ...session.user, roles },
      session: session.session,
    });
  }
}
