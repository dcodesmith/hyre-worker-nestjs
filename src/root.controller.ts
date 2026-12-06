import { BadRequestException, Controller, Get, Query } from "@nestjs/common";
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

function formatRootTimestamp(now: Date, timeZone?: string): string {
  if (!timeZone) {
    return now.toISOString();
  }

  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      dateStyle: "short",
      timeStyle: "medium",
    }).format(now);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new BadRequestException("Invalid time zone");
    }
    throw error;
  }
}

@Controller()
export class RootController {
  constructor(private readonly configService: ConfigService<EnvConfig>) {}

  @Get()
  getRootInfo(@Query("tz") tz?: string): RootInfoResponse {
    const timestamp = formatRootTimestamp(new Date(), tz);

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
