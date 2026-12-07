import { MiddlewareConsumer, Module, type NestModule } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { LoggerModule } from "nestjs-pino";
import { stripQueryString } from "../../../common/http/request-url.helper";
import { serializeErrorForLog } from "../../../common/logging/error-logging.helper";
import { RequestIdMiddleware } from "../../../common/middlewares/request-id.middleware";
import { classifyAgentTraffic } from "../../../common/observability/agent-traffic.helper";
import { type EnvConfig } from "../../../config/env.config";
import { parseOtlpHeaders } from "../../../config/tracing.config";
import { PINO_REDACT_PATHS } from "./pino-redact.const";
import { TelemetryLifecycleService } from "./telemetry-lifecycle.service";

@Module({
  providers: [TelemetryLifecycleService],
  imports: [
    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService<EnvConfig>) => {
        const nodeEnv = configService.get("NODE_ENV", { infer: true });
        const isDev = nodeEnv === "development";
        const isTest = nodeEnv === "test";
        const otlpLogsEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
        const otlpHeaders = parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS);

        if (isTest) {
          return {
            pinoHttp: {
              level: "silent",
            },
          };
        }

        const targets = [];

        if (isDev) {
          targets.push({
            target: "pino-pretty",
            options: {
              colorize: true,
              singleLine: true,
              translateTime: "HH:MM:ss.l",
              ignore: "pid,hostname",
            },
            level: process.env.LOG_LEVEL || "debug",
          });
        } else {
          if (otlpLogsEndpoint) {
            targets.push({
              target: "pino-opentelemetry-transport",
              options: {
                url: otlpLogsEndpoint,
                headers: otlpHeaders,
                resourceAttributes: {
                  "service.name": process.env.OTEL_SERVICE_NAME || "hyre-worker-nestjs",
                  "service.version": process.env.DEPLOYMENT_VERSION || "local",
                  "deployment.environment.name":
                    process.env.APP_ENV || process.env.NODE_ENV || "development",
                  ...(process.env.FLY_MACHINE_ID && {
                    "service.instance.id": process.env.FLY_MACHINE_ID,
                  }),
                  ...(process.env.FLY_REGION && { "cloud.region": process.env.FLY_REGION }),
                },
              },
              level: process.env.LOG_LEVEL || "info",
            });
          }

          targets.push({
            target: "pino/file",
            options: {},
            level: process.env.LOG_LEVEL || "info",
          });
        }

        return {
          pinoHttp: {
            level: process.env.LOG_LEVEL || (isDev ? "debug" : "info"),
            transport: targets.length > 0 ? { targets } : undefined,
            redact: {
              paths: [...PINO_REDACT_PATHS],
              censor: "[REDACTED]",
            },
            autoLogging: {
              ignore: (req) => req.url === "/health" || req.url?.startsWith("/queues"),
            },
            customProps: (req) => {
              const traffic = classifyAgentTraffic(req.headers["user-agent"]);
              return {
                requestId: req.headers["x-request-id"],
                trafficCategory: traffic.category,
                ...(traffic.agentName ? { agentName: traffic.agentName } : {}),
              };
            },
            serializers: {
              err: serializeErrorForLog,
              req: (req) => ({
                id: req.id,
                method: req.method,
                url: stripQueryString(req.url),
                remoteAddress: req.remoteAddress,
                remotePort: req.remotePort,
              }),
            },
          },
        };
      },
      inject: [ConfigService],
    }),
  ],
})
export class ObservabilityModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes("*");
  }
}
