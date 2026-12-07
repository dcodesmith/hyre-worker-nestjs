import { HttpStatus, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AxiosInstance } from "axios";
import { PinoLogger } from "nestjs-pino";
import { EnvConfig } from "src/config/env.config";
import { type ErrorInfo, HttpClientService } from "../http-client/http-client.service";
import { FALLBACK_DURATION_MINUTES, LAGOS_AIRPORT_COORDS } from "./maps.const";
import type { DriveTimeResult, GoogleRoutesOrigin, GoogleRoutesResponse } from "./maps.interface";

@Injectable()
export class MapsService {
  private readonly apiKey: string | undefined;
  private readonly baseUrl = "https://routes.googleapis.com/directions/v2:computeRoutes";
  private readonly httpClient: AxiosInstance;

  constructor(
    private readonly configService: ConfigService<EnvConfig>,
    private readonly httpClientService: HttpClientService,
    private readonly logger: PinoLogger,
  ) {
    this.apiKey = this.configService.get("GOOGLE_DISTANCE_MATRIX_API_KEY", { infer: true });

    this.httpClient = this.httpClientService.createClient({
      timeout: 30000,
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": this.apiKey,
        "X-Goog-FieldMask": "routes.duration,routes.distanceMeters,routes.legs.endLocation",
      },
      serviceName: "GoogleMaps",
    });

    this.logger.setContext(MapsService.name);
  }

  /**
   * Calculate drive time from Lagos airport to a destination address
   *
   * @param destinationAddress - The destination address (e.g., "Victoria Island, Lagos")
   * @returns Drive time result with duration in minutes
   */
  async calculateAirportTripDuration(destinationAddress: string): Promise<DriveTimeResult> {
    return this.computeRoute(
      { location: { latLng: LAGOS_AIRPORT_COORDS } },
      destinationAddress,
      "calculateAirportTripDuration",
    );
  }

  /**
   * Core route computation logic for airport trip duration
   */
  private async computeRoute(
    origin: GoogleRoutesOrigin,
    destinationAddress: string,
    methodName: string,
  ): Promise<DriveTimeResult> {
    try {
      const { data } = await this.httpClient.post<GoogleRoutesResponse>(this.baseUrl, {
        origin,
        destination: { address: destinationAddress },
        travelMode: "DRIVE",
        routingPreference: "TRAFFIC_AWARE",
        departureTime: this.getNextDepartureTime(),
      });

      if (!data.routes || data.routes.length === 0) {
        this.logger.warn({ destinationLength: destinationAddress.length }, "No routes found");
        return {
          durationMinutes: FALLBACK_DURATION_MINUTES,
          distanceMeters: 0,
          isEstimate: true,
          routeFound: false,
        };
      }

      const route = data.routes[0];
      const durationSeconds = Number.parseInt(route.duration.replace("s", ""), 10);
      const durationMinutes = Math.ceil(durationSeconds / 60);
      const destinationCoords = route.legs?.[route.legs.length - 1]?.endLocation?.latLng;

      this.logger.debug(
        {
          destinationLength: destinationAddress.length,
          durationMinutes,
          distanceMeters: route.distanceMeters,
        },
        "Drive time calculated",
      );

      return {
        durationMinutes,
        distanceMeters: route.distanceMeters,
        isEstimate: false,
        routeFound: true,
        ...(destinationCoords ? { destinationCoords } : {}),
      };
    } catch (error) {
      const errorInfo = this.httpClientService.handleError(error, methodName, "GoogleMaps");

      this.logger.error(
        {
          status: errorInfo.status,
          error: errorInfo.message,
          destinationLength: destinationAddress.length,
        },
        "Google Routes API error",
      );

      return {
        durationMinutes: FALLBACK_DURATION_MINUTES,
        distanceMeters: 0,
        isEstimate: true,
        ...(this.isTransientProviderError(errorInfo) ? {} : { routeFound: false }),
      };
    }
  }

  private isTransientProviderError(errorInfo: ErrorInfo): boolean {
    return (
      errorInfo.isNetworkError ||
      errorInfo.status === undefined ||
      errorInfo.status === HttpStatus.REQUEST_TIMEOUT ||
      errorInfo.status === HttpStatus.TOO_MANY_REQUESTS ||
      errorInfo.status >= HttpStatus.INTERNAL_SERVER_ERROR
    );
  }

  /**
   * Get next departure time for traffic-aware routing
   * Uses current time + 1 hour to get realistic traffic estimates
   */
  private getNextDepartureTime(): string {
    const now = new Date();
    now.setHours(now.getHours() + 1);
    return now.toISOString();
  }
}
