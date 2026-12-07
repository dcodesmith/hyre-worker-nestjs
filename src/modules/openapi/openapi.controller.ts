import { Controller, Get, Header, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ClientIpThrottlerGuard } from "../../common/throttling/client-ip-throttler.guard";
import type { OpenApiDocument } from "./openapi.interface";
import { OpenApiService } from "./openapi.service";

@Controller()
export class OpenApiController {
  constructor(private readonly openApiService: OpenApiService) {}

  @Get("openapi.json")
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header("Content-Type", "application/json; charset=utf-8")
  @Header("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400")
  @Header("Access-Control-Allow-Origin", "*")
  getOpenApiDocument(): OpenApiDocument {
    return this.openApiService.getDocument();
  }
}
