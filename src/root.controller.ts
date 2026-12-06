import { Controller, Get, Query } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvConfig } from "./config/env.config";

type RootInfoResponse = {
  service: string;
  status: "ok";
  environment: string;
  deployment: {
    version: string;
    commit: string;
  };
  timestamp: string;
};

@Controller()
export class RootController {
  constructor(private readonly configService: ConfigService<EnvConfig>) {}

  @Get()
  getRootInfo(@Query("tz") tz?: string): RootInfoResponse {
    const now = new Date();
    const timestamp = tz
      ? new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "short",
          timeStyle: "medium",
        }).format(now)
      : now.toISOString();

    return {
      service: "hyre-worker-nestjs",
      status: "ok",
      environment: this.configService.get("APP_ENV", { infer: true }) ?? "unknown",
      deployment: {
        version: this.configService.get("DEPLOYMENT_VERSION", { infer: true }) ?? "unknown",
        commit: this.configService.get("DEPLOYMENT_COMMIT", { infer: true }) ?? "unknown",
      },
      timestamp,
    };
  }
}
