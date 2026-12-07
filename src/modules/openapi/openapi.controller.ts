import { Controller, Get, Header, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { PinoLogger } from "nestjs-pino";
import { classifyAgentTraffic } from "../../common/observability/agent-traffic.helper";
import { ClientIpThrottlerGuard } from "../../common/throttling/client-ip-throttler.guard";
import type { OpenApiDocument } from "./openapi.interface";
import { OpenApiService } from "./openapi.service";

@Controller()
export class OpenApiController {
  constructor(
    private readonly openApiService: OpenApiService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(OpenApiController.name);
  }

  @Get("openapi.json")
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header("Content-Type", "application/json; charset=utf-8")
  @Header("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
  @Header("Access-Control-Allow-Origin", "*")
  getOpenApiDocument(@Req() request: Pick<Request, "headers">): OpenApiDocument {
    const traffic = classifyAgentTraffic(request.headers["user-agent"]);
    this.logger.info(
      {
        event: "openapi.download",
        trafficCategory: traffic.category,
        agentName: traffic.agentName,
      },
      "Served OpenAPI document",
    );
    return this.openApiService.getDocument();
  }
}
