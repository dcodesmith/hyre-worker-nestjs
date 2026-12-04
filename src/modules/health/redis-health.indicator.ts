import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { type HealthIndicatorResult, HealthIndicatorService } from "@nestjs/terminus";
import Redis from "ioredis";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "../../config/env.config";

@Injectable()
export class RedisHealthIndicator implements OnModuleDestroy {
  private redis?: Redis;

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(RedisHealthIndicator.name);
  }

  async check(key: string): Promise<HealthIndicatorResult> {
    const indicator = this.healthIndicatorService.check(key);
    let client: Redis | undefined;

    try {
      client = this.getClient();
      const pong = await client.ping();

      if (pong !== "PONG") {
        return indicator.down({ message: `Unexpected PING response: ${pong}` });
      }

      return indicator.up();
    } catch (error) {
      if (client && this.redis === client) {
        client.disconnect();
        this.redis = undefined;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn({ error: message }, "Redis health check failed");
      return indicator.down({ message });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis?.quit().catch(() => this.redis?.disconnect());
  }

  private getClient(): Redis {
    if (!this.redis || this.redis.status === "end") {
      const redisUrl = this.configService.get("REDIS_URL", { infer: true });
      const url = new URL(redisUrl);

      this.redis = new Redis(redisUrl, {
        connectTimeout: 3000,
        commandTimeout: 3000,
        maxRetriesPerRequest: 1,
        lazyConnect: true,
        ...(url.protocol === "rediss:" && { tls: { servername: url.hostname } }),
      });
      this.redis.on("error", (error) => {
        this.logger.debug({ error: error.message }, "Redis health client error");
      });
    }

    return this.redis;
  }
}
