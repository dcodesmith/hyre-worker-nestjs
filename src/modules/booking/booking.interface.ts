import type { IncomingHttpHeaders } from "node:http";
import type {
  Booking,
  BookingStatus,
  BookingType,
  PaymentStatus,
  Prisma,
  ServiceTier,
  VehicleType,
} from "@prisma/client";
import type Decimal from "decimal.js";
import type { ClientRequestContext } from "../../common/client-request";
import type { ResolvedBookingAddon } from "../addons/addons.interface";
import type { AnalyticsChannelValue } from "../analytics/analytics.interface";
import type { AuthSession } from "../auth/guards/session.guard";
import type { BookingFinancials, CarPricing } from "./booking-calculation.interface";
import type { CreateBookingInput } from "./dto/create-booking.dto";

/**
 * Car data with pricing for booking creation.
 * `ownerId` is required so the calculation service can resolve promotions
 * for the correct fleet owner.
 */
export interface CarWithPricing extends CarPricing {
  id: string;
  ownerId: string;
}

export interface BookingCar extends CarWithPricing {
  serviceTier: ServiceTier;
  vehicleType: VehicleType;
}

export type GuestContactSource = "WEB_GUEST_FORM" | "WHATSAPP_AGENT";

export interface BookingCreationContext {
  analyticsChannel?: AnalyticsChannelValue;
  guestContactSource?: GuestContactSource;
  requireFlightWindowConfirmation?: boolean;
}

export interface CreateBookingRequest {
  input: CreateBookingInput;
  sessionUser: AuthSession["user"] | null;
  idempotencyKey: string;
  context?: BookingCreationContext;
  requestHeaders?: IncomingHttpHeaders;
}

export interface CalculateBookingFinancialsParams {
  booking: CreateBookingInput;
  car: CarWithPricing;
  legs: GeneratedLeg[];
  addons: ResolvedBookingAddon[];
  referralDiscountAmount: Decimal;
  userCreditsBalance: Decimal;
  tx?: Prisma.TransactionClient;
}

export interface ResumeBookingPaymentParams {
  idempotencyId: string;
  bookingId: string;
  bookingInput: CreateBookingInput;
  sessionUser: AuthSession["user"] | null;
}

export interface ValidateAndGetFlightDataParams {
  flightNumber: string;
  pickupDate: Date;
  dropOffAddress: string;
  flightDate?: string;
}

export interface CreateBookingWithPaymentParams {
  idempotencyId: string;
  booking: CreateBookingInput;
  sessionUser: AuthSession["user"] | null;
  context?: BookingCreationContext;
  legs: GeneratedLeg[];
  financials: BookingFinancials;
  customerDetails: CustomerDetails;
  flightData: FlightDataForBooking | null;
  preliminaryReferralEligibility: ReferralEligibility;
  client: ClientRequestContext;
  analyticsChannel: AnalyticsChannelValue;
}

export interface CreatePaymentAndSyncParams {
  idempotencyId: string;
  createdBooking: Booking;
  totalAmount: Decimal;
  customerDetails: CustomerDetails;
  callbackUrl?: string;
  isGuest?: boolean;
}

export interface SyncPaymentIntentWithBookingParams {
  idempotencyId: string;
  bookingId: string;
  paymentIntentId: string;
  reservationExpiresAt: Date;
  paymentStatusTokenHash: string | null;
  response: CreateBookingResponse;
}

/**
 * Result from referral eligibility check
 */
export interface ReferralEligibility {
  eligible: boolean;
  referrerUserId: string | null;
  discountAmount: Decimal;
  rewardAmount: Decimal;
}

/**
 * Flight data needed for booking creation
 */
export interface FlightDataForBooking {
  flightId: string;
  arrivalTime: Date;
  departureTime: Date;
  scheduledArrival?: Date;
  estimatedArrival?: Date;
  actualArrival?: Date;
  delayMinutes?: number;
  aircraftType?: string;
  isLive?: boolean;
  flightNumber: string;
  /** Origin airport ICAO code (e.g., "EGLL") */
  originCode: string | undefined;
  /** Origin airport IATA code (e.g., "LHR") */
  originCodeIATA: string | undefined;
  /** Origin airport timezone in TZ database format. */
  originTimezone: string | undefined;
  /** Origin airport name (e.g., "London Heathrow") */
  originName: string | undefined;
  /** Destination airport ICAO code (e.g., "DNMM") */
  destinationCode: string | undefined;
  /** Destination airport IATA code (e.g., "LOS") */
  destinationIATA: string | undefined;
  /** Destination airport name (e.g., "Murtala Muhammed International Airport") */
  destinationName: string | undefined;
  /** Destination city (e.g., "Lagos") */
  destinationCity: string | undefined;
  /** Drive time from airport to drop-off location in minutes */
  driveTimeMinutes?: number;
}

/**
 * Customer details for payment intent
 */
export interface CustomerDetails {
  email: string;
  name: string;
  phoneNumber: string | undefined;
}

export interface CreateBookingResponse {
  bookingId: string;
  txRef: string;
  checkoutUrl: string;
  totalAmount: number;
  currency: "NGN";
  bookingStatus: BookingStatus;
  reservationExpiresAt: string;
  paymentStatusToken?: string;
}

export type BookingPaymentLifecycleState =
  | "PENDING"
  | "VERIFYING"
  | "CONFIRMED"
  | "FAILED"
  | "CANCELLED"
  | "EXPIRED";

export interface BookingPaymentStatusResponse {
  bookingId: string;
  bookingReference: string;
  txRef: string;
  bookingStatus: BookingStatus;
  paymentStatus: PaymentStatus;
  paymentId: string | null;
  totalAmount: number;
  reservationExpiresAt: string | null;
  lifecycleState: BookingPaymentLifecycleState;
}

export interface GuestBookingAccessRequestResponse {
  message: string;
}

export interface GuestBookingDetailsResponse {
  bookingId: string;
  bookingReference: string;
  status: BookingStatus;
  paymentStatus: PaymentStatus;
  bookingType: BookingType;
  startDate: string;
  endDate: string;
  pickupLocation: string;
  returnLocation: string;
  specialRequests: string | null;
  cancellationReason: string | null;
  flightNumber: string | null;
  totalAmount: number;
  currency: "NGN";
  accessExpiresAt: string;
  addons: Array<{
    code: string;
    name: string;
    pricingUnit: "PER_BOOKING" | "PER_LEG";
    unitPrice: number;
    quantity: number;
    totalPrice: number;
  }>;
  car: {
    make: string;
    model: string;
    year: number;
    images: string[];
  };
  chauffeur: {
    name: string | null;
    phoneNumber: string | null;
    image: string | null;
  } | null;
  legs: Array<{
    id: string;
    legDate: string;
    legStartTime: string;
    legEndTime: string;
    extensions: Array<{
      id: string;
      extensionStartTime: string;
      extensionEndTime: string;
      extendedDurationHours: number;
      status: string;
      paymentStatus: PaymentStatus;
    }>;
  }>;
}

export interface CreateExtensionResponse {
  extensionId: string;
  paymentIntentId: string;
  checkoutUrl: string;
}

export interface BookingLegExtensionEligibility {
  canExtend: boolean;
  maxExtendableHours: number;
}

/**
 * Booking availability check result
 */
export interface CarAvailabilityResult {
  available: boolean;
  conflictingBookings?: Array<{
    id: string;
    startDate: Date;
    endDate: Date;
  }>;
}

export interface DateValidationInput {
  startDate: Date;
  endDate: Date;
  bookingType: BookingType;
}

export interface CarAvailabilityInput {
  carId: string;
  startDate: Date;
  endDate: Date;
  excludeBookingId?: string;
}

export interface GeneratedLeg {
  legDate: Date;
  legStartTime: Date;
  legEndTime: Date;
}

/**
 * Base fields shared by all leg generation inputs
 */
interface BaseLegInput {
  startDate: Date;
  endDate: Date;
}

/**
 * DAY booking leg input - requires pickupTime
 */
interface DayLegInput extends BaseLegInput {
  bookingType: "DAY";
  pickupTime: string;
}

/**
 * NIGHT booking leg input - fixed 23:00-05:00, no pickupTime needed
 */
interface NightLegInput extends BaseLegInput {
  bookingType: "NIGHT";
}

/**
 * FULL_DAY booking leg input - requires pickupTime
 */
interface FullDayLegInput extends BaseLegInput {
  bookingType: "FULL_DAY";
  pickupTime: string;
}

/**
 * AIRPORT_PICKUP booking leg input - optional flight arrival and drive time
 */
interface AirportPickupLegInput extends BaseLegInput {
  bookingType: "AIRPORT_PICKUP";
  flightArrivalTime?: Date;
  driveTimeMinutes?: number;
}

/**
 * Discriminated union for leg generation input.
 * TypeScript will enforce that:
 * - DAY and FULL_DAY require pickupTime
 * - NIGHT requires no additional fields
 * - AIRPORT_PICKUP optionally accepts flightArrivalTime and driveTimeMinutes
 */
export type LegGenerationInput =
  | DayLegInput
  | NightLegInput
  | FullDayLegInput
  | AirportPickupLegInput;

export type CurrentBookingRecord = {
  id: string;
  userId: string | null;
  carId: string;
  chauffeurId: string | null;
  type: BookingType;
  status: BookingStatus;
  paymentStatus: PaymentStatus;
  startDate: Date;
  endDate: Date;
  pickupLocation: string;
  returnLocation: string;
};

export interface BookingWindowedUpdateInput {
  bookingId: string;
  userId: string;
  currentStartDate: Date;
  currentEndDate: Date;
  modificationCutoffAt: Date;
  newStartDate?: Date;
  newEndDate?: Date;
  newPickupLocation?: string;
  newReturnLocation?: string;
}
