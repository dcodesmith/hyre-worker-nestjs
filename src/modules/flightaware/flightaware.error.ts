import { HttpStatus } from "@nestjs/common";
import { AppException } from "../../common/errors/app.exception";

/**
 * Error codes for FlightAware-related errors.
 * These are machine-readable codes that can be used by clients.
 */
export const FlightAwareErrorCode = {
  FLIGHT_NOT_FOUND: "FLIGHT_NOT_FOUND",
  FLIGHT_ALREADY_LANDED: "FLIGHT_ALREADY_LANDED",
  INVALID_FLIGHT_NUMBER: "INVALID_FLIGHT_NUMBER",
  NON_LAGOS_DESTINATION: "NON_LAGOS_DESTINATION",
  API_ERROR: "FLIGHTAWARE_API_ERROR",
  FLIGHT_RECORD_NOT_FOUND: "FLIGHT_RECORD_NOT_FOUND",
  FLIGHT_SEARCH_RATE_LIMIT_EXCEEDED: "FLIGHT_SEARCH_RATE_LIMIT_EXCEEDED",
} as const;

/**
 * Base exception for FlightAware-related errors.
 */
export class FlightAwareException extends AppException {
  constructor(errorCode: string, detail: string, status: HttpStatus, title: string) {
    super(errorCode, detail, status, {
      type: errorCode,
      title,
    });
  }
}

/**
 * Exception when a flight is not found.
 */
export class FlightNotFoundException extends FlightAwareException {
  constructor(flightNumber: string, date: string) {
    super(
      FlightAwareErrorCode.FLIGHT_NOT_FOUND,
      `Flight ${flightNumber} not found for ${date}. Please verify the flight number and date.`,
      HttpStatus.NOT_FOUND,
      "Flight Not Found",
    );
  }
}

/**
 * Exception when a flight has already landed.
 */
export class FlightAlreadyLandedException extends FlightAwareException {
  constructor(flightNumber: string, landedTime: string, nextFlightDate?: string) {
    const detail = nextFlightDate
      ? `Flight ${flightNumber} has already landed at ${landedTime}. The next flight is on ${nextFlightDate}.`
      : `Flight ${flightNumber} has already landed at ${landedTime}.`;

    super(
      FlightAwareErrorCode.FLIGHT_ALREADY_LANDED,
      detail,
      HttpStatus.CONFLICT,
      "Flight Already Landed",
    );
  }
}

/**
 * Exception for invalid flight number format.
 */
export class InvalidFlightNumberException extends FlightAwareException {
  constructor(flightNumber: string) {
    super(
      FlightAwareErrorCode.INVALID_FLIGHT_NUMBER,
      `Invalid flight number format: ${flightNumber}. Expected format: 2-3 alphanumeric airline code + 1-5 digits (e.g., BA74, AA123)`,
      HttpStatus.BAD_REQUEST,
      "Invalid Flight Number",
    );
  }
}

/**
 * Exception when a flight does not arrive at a supported pickup airport (Lagos / LOS).
 */
export class FlightNonLagosDestinationException extends FlightAwareException {
  constructor(flightNumber: string, origin: string, destination: string) {
    super(
      FlightAwareErrorCode.NON_LAGOS_DESTINATION,
      `Flight ${flightNumber.toUpperCase()} flies from ${origin} to ${destination}. We only provide airport pickup for flights arriving in Lagos (LOS).`,
      HttpStatus.UNPROCESSABLE_ENTITY,
      "Unsupported Pickup Destination",
    );
  }
}

/**
 * Exception for FlightAware API errors.
 */
export class FlightAwareApiException extends FlightAwareException {
  readonly isPermanent: boolean;

  constructor(message: string, options?: { isPermanent?: boolean }) {
    super(FlightAwareErrorCode.API_ERROR, message, HttpStatus.BAD_GATEWAY, "FlightAware API Error");
    this.isPermanent = options?.isPermanent ?? false;
  }
}

export class FlightSearchRateLimitExceededException extends FlightAwareException {
  constructor() {
    super(
      FlightAwareErrorCode.FLIGHT_SEARCH_RATE_LIMIT_EXCEEDED,
      "Too many flight search requests. Please try again shortly.",
      HttpStatus.TOO_MANY_REQUESTS,
      "Too Many Requests",
    );
  }
}

export class FlightRecordNotFoundException extends FlightAwareException {
  constructor(flightId: string) {
    super(
      FlightAwareErrorCode.FLIGHT_RECORD_NOT_FOUND,
      `Flight with id ${flightId} was not found in the database.`,
      HttpStatus.NOT_FOUND,
      "Flight Record Not Found",
    );
  }
}
