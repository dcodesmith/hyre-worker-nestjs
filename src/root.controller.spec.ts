import { HttpStatus, type INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RootController } from "./root.controller";

describe("RootController", () => {
  let app: INestApplication;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [RootController],
      providers: [
        {
          provide: ConfigService,
          useValue: new ConfigService({
            APP_ENV: "test",
            DEPLOYMENT_VERSION: "dev-test",
            DEPLOYMENT_COMMIT: "abc123",
          }),
        },
      ],
    }).compile();

    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns an ISO timestamp when tz is omitted", async () => {
    const response = await request(app.getHttpServer()).get("/").expect(HttpStatus.OK);

    expect(response.body).toMatchObject({
      service: "hyre-worker-nestjs",
      status: "ok",
      environment: "test",
      deployment: {
        version: "dev-test",
        commit: "abc123",
      },
    });
    expect(response.body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("formats the timestamp when tz is a valid IANA time zone", async () => {
    const response = await request(app.getHttpServer())
      .get("/")
      .query({ tz: "UTC" })
      .expect(HttpStatus.OK);

    expect(response.body.timestamp).toMatch(/^\d{2}\/\d{2}\/\d{4}, \d{2}:\d{2}:\d{2}$/);
  });

  it("rejects an invalid time zone instead of failing the request", async () => {
    await request(app.getHttpServer())
      .get("/")
      .query({ tz: "Not/AZone" })
      .expect(HttpStatus.BAD_REQUEST);
  });
});
