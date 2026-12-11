import "dotenv/config";
import { captureException, flushSentry, registerUnhandledRejectionHandler } from "./sentry";
import { shutdownOpenTelemetry } from "./tracing";
import "reflect-metadata";

registerUnhandledRejectionHandler();

import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import { Logger as NestPinoLogger } from "nestjs-pino";
import { AppModule } from "./app.module";
import { stampClientHeaders } from "./common/client-request";
import type { EnvConfig } from "./config/env.config";
import { AuthService } from "./modules/auth/auth.service";
import { isOriginAllowed } from "./modules/auth/origin-pattern";

async function bootstrap() {
  const logger = new Logger("Bootstrap");

  try {
    logger.log("Starting application...");

    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      bufferLogs: true,
      rawBody: true,
    });

    // Use Pino logger for all application logging
    // biome-ignore lint/correctness/useHookAtTopLevel: <nestjs hook, not react>
    app.useLogger(app.get(NestPinoLogger));

    // Client IP comes only from fly-client-ip or edge-authenticated cf-connecting-ip.
    app.set("trust proxy", false);

    // Security headers
    app.use(helmet());

    // Bull Board requires inline scripts and styles - apply relaxed CSP
    app.use("/queues", (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; font-src 'self' data:",
      );
      next();
    });

    const configService = app.get(ConfigService<EnvConfig>);

    const edgeSecret = configService.get("EDGE_CLIENT_SECRET", { infer: true });
    if (configService.get("APP_ENV", { infer: true }) === "production" && !edgeSecret) {
      logger.warn("EDGE_CLIENT_SECRET is not set; cf-connecting-ip will not be trusted");
    }

    // Overwrite client-supplied x-hyre-client-ip/x-hyre-country before any route reads them.
    app.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      stampClientHeaders(req.headers, edgeSecret);
      next();
    });

    // Browser CORS uses deployed web origins only. LOCAL_WEB_ORIGINS is trusted
    // by Better Auth and role checks on the development API, not by CORS.
    const authService = app.get(AuthService);
    const allowedOriginPatterns = authService.getCorsOriginPatterns();

    if (allowedOriginPatterns.length > 0) {
      app.enableCors({
        origin: (origin, callback) => {
          // Non-browser callers (mobile, server-to-server, curl) don't always
          // send Origin; let those through and rely on auth/CSRF for safety.
          if (!origin) {
            return callback(null, true);
          }
          callback(null, isOriginAllowed(origin, allowedOriginPatterns));
        },
        credentials: true,
        allowedHeaders: [
          "Content-Type",
          "Authorization",
          "Cookie",
          "X-Guest-Booking-Token",
          "X-Client-Type",
          "X-Search-Id",
          "X-Anonymous-Session-Id",
          "X-Request-Id",
        ],
        exposedHeaders: ["Set-Cookie", "Content-Disposition", "X-Search-Id"],
      });
    }

    app.enableShutdownHooks();

    const port = configService.get("PORT", { infer: true });
    const host = configService.get("HOST", { infer: true });
    const timezone = configService.get("TZ", { infer: true });

    const server = await app.listen(port, host);
    // Stay above the edge proxy's idle timeout so it never reuses a socket Node is closing.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;

    logger.log(
      `Application started successfully on ${host}:${port} (Timezone: ${timezone}, Current time: ${new Date().toLocaleString("en-US", { timeZone: timezone })})`,
    );
  } catch (error) {
    captureException(error, {
      message: "Application bootstrap failed",
      tags: { "error.source": "bootstrap" },
    });
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorStack = error instanceof Error ? error.stack : undefined;
    logger.error(`Failed to start application: ${errorMessage}`);
    // Ensure error is visible even if logger hasn't flushed
    console.error(`[Bootstrap] Failed to start:`, errorMessage);
    if (errorStack) console.error(errorStack);
    await Promise.allSettled([flushSentry(), shutdownOpenTelemetry()]);
    process.exit(1);
  }
}

bootstrap();
