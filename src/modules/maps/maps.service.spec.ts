import { HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import { PinoLogger } from "nestjs-pino";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import {
  createAxiosErrorWithRequest,
  createAxiosErrorWithResponse,
  createMockAxiosInstance,
  createMockHttpClientService,
} from "../http-client/http-client.fixtures";
import { HttpClientService } from "../http-client/http-client.service";
import { MapsService } from "./maps.service";

describe("MapsService", () => {
  let service: MapsService;
  let logger: PinoLogger;
  let mockHttpClient: ReturnType<typeof createMockAxiosInstance>;
  let mockHttpClientService: ReturnType<typeof createMockHttpClientService>;

  const createService = async (apiKey: string | undefined) => {
    const mockConfigService = {
      get: vi.fn((key: string) => {
        if (key === "GOOGLE_DISTANCE_MATRIX_API_KEY") return apiKey;
        return undefined;
      }),
    };

    mockHttpClient = createMockAxiosInstance();
    mockHttpClientService = createMockHttpClientService(mockHttpClient);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MapsService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: HttpClientService, useValue: mockHttpClientService },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    const created = module.get<MapsService>(MapsService);
    logger = module.get(PinoLogger);
    return created;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("MapsService", () => {
    beforeEach(async () => {
      service = await createService("test-api-key");
    });

    describe("calculateAirportTripDuration", () => {
      it("requests routes.legs.endLocation in X-Goog-FieldMask", () => {
        expect(mockHttpClientService.createClient).toHaveBeenCalledWith(
          expect.objectContaining({
            headers: expect.objectContaining({
              "X-Goog-FieldMask": "routes.duration,routes.distanceMeters,routes.legs.endLocation",
            }),
          }),
        );
      });

      it("should calculate drive time from airport to destination and extract destinationCoords", async () => {
        mockHttpClient.post.mockResolvedValueOnce({
          data: {
            routes: [
              {
                duration: "3600s",
                distanceMeters: 25000,
                legs: [
                  {
                    endLocation: {
                      latLng: { latitude: 6.4281, longitude: 3.4219 },
                    },
                  },
                ],
              },
            ],
          },
        });

        const result = await service.calculateAirportTripDuration("Victoria Island, Lagos");

        expect(result.durationMinutes).toBe(60);
        expect(result.distanceMeters).toBe(25000);
        expect(result.isEstimate).toBe(false);
        expect(result.routeFound).toBe(true);
        expect(result.destinationCoords).toEqual({ latitude: 6.4281, longitude: 3.4219 });
        expect(logger.debug).toHaveBeenCalledWith(
          expect.objectContaining({ destinationLength: "Victoria Island, Lagos".length }),
          "Drive time calculated",
        );
        expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain(
          "Victoria Island, Lagos",
        );

        expect(mockHttpClient.post).toHaveBeenCalledWith(
          "https://routes.googleapis.com/directions/v2:computeRoutes",
          expect.objectContaining({
            origin: expect.objectContaining({
              location: expect.objectContaining({
                latLng: {
                  latitude: 6.5774,
                  longitude: 3.3212,
                },
              }),
            }),
            destination: expect.objectContaining({
              address: "Victoria Island, Lagos",
            }),
          }),
        );
      });

      it("should round up duration to nearest minute", async () => {
        mockHttpClient.post.mockResolvedValueOnce({
          data: {
            routes: [
              {
                duration: "3601s", // 60 min 1 sec -> should round to 61
                distanceMeters: 25000,
              },
            ],
          },
        });

        const result = await service.calculateAirportTripDuration("Victoria Island, Lagos");

        expect(result.durationMinutes).toBe(61);
      });

      it("should return fallback on API error without marking routeFound false", async () => {
        const axiosError = createAxiosErrorWithResponse(HttpStatus.INTERNAL_SERVER_ERROR, {
          message: "Internal server error",
        });
        mockHttpClient.post.mockRejectedValueOnce(axiosError);

        const result = await service.calculateAirportTripDuration("Victoria Island, Lagos");

        expect(result.durationMinutes).toBe(180);
        expect(result.isEstimate).toBe(true);
        expect(result.routeFound).toBeUndefined();
        expect(result.destinationCoords).toBeUndefined();
      });

      it("should return fallback with routeFound=false when no routes found", async () => {
        mockHttpClient.post.mockResolvedValueOnce({
          data: { routes: [] },
        });

        const result = await service.calculateAirportTripDuration("Invalid Address");

        expect(result.durationMinutes).toBe(180);
        expect(result.isEstimate).toBe(true);
        expect(result.routeFound).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
          { destinationLength: "Invalid Address".length },
          "No routes found",
        );
      });

      it("should return fallback on network error without marking routeFound false", async () => {
        const axiosError = createAxiosErrorWithRequest("Network error");
        mockHttpClient.post.mockRejectedValueOnce(axiosError);

        const result = await service.calculateAirportTripDuration("Victoria Island, Lagos");

        expect(result.durationMinutes).toBe(180);
        expect(result.isEstimate).toBe(true);
        expect(result.routeFound).toBeUndefined();
      });

      it.each([HttpStatus.BAD_REQUEST, HttpStatus.FORBIDDEN])(
        "should mark routeFound=false on permanent %i provider errors",
        async (status) => {
          const axiosError = createAxiosErrorWithResponse(status, {
            message: "Permanent client/provider error",
          });
          mockHttpClient.post.mockRejectedValueOnce(axiosError);

          const result = await service.calculateAirportTripDuration("Invalid Destination");

          expect(result.durationMinutes).toBe(180);
          expect(result.isEstimate).toBe(true);
          expect(result.routeFound).toBe(false);
        },
      );

      it.each([HttpStatus.REQUEST_TIMEOUT, HttpStatus.TOO_MANY_REQUESTS])(
        "should allow outage fallback on transient %i errors",
        async (status) => {
          const axiosError = createAxiosErrorWithResponse(status, {
            message: "Transient error",
          });
          mockHttpClient.post.mockRejectedValueOnce(axiosError);

          const result = await service.calculateAirportTripDuration("Victoria Island, Lagos");

          expect(result.durationMinutes).toBe(180);
          expect(result.isEstimate).toBe(true);
          expect(result.routeFound).toBeUndefined();
        },
      );
    });
  });
});
