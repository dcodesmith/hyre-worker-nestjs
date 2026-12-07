import {
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { PinoLogger } from "nestjs-pino";
import { readClientRequest } from "../../common/client-request";
import { ZodBody, ZodParam, ZodQuery } from "../../common/decorators/zod-validation.decorator";
import { classifyAgentTraffic } from "../../common/observability/agent-traffic.helper";
import { ClientIpThrottlerGuard } from "../../common/throttling/client-ip-throttler.guard";
import type { EnvConfig } from "../../config/env.config";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { OptionalSessionGuard } from "../auth/guards/optional-session.guard";
import type { AuthSession } from "../auth/guards/session.guard";
import { SessionGuard } from "../auth/guards/session.guard";
import {
  type CheckPhoneVerificationDto,
  checkPhoneVerificationSchema,
  type SendPhoneVerificationDto,
  sendPhoneVerificationSchema,
} from "../verification/account-verification.dto";
import { PhoneVerificationService } from "../verification/phone-verification.service";
import { VerificationThrottlerGuard } from "../verification/verification-throttler.guard";
import { BOOKING_CREATION_THROTTLE_LIMIT, BOOKING_CREATION_THROTTLE_TTL_MS } from "./booking.const";
import {
  BookingRequestInProgressException,
  ExtensionRequestInProgressException,
} from "./booking.error";
import type {
  CreateBookingResponse,
  CreateExtensionResponse,
  GuestBookingAccessRequestResponse,
  GuestBookingDetailsResponse,
} from "./booking.interface";
import { BookingCancellationService } from "./booking-cancellation.service";
import { BookingCreationService } from "./booking-creation.service";
import { BookingExtensionService } from "./booking-extension.service";
import { BookingPricingPreviewService } from "./booking-pricing-preview.service";
import { BookingReadService } from "./booking-read.service";
import { BookingReceiptService } from "./booking-receipt.service";
import { BookingReceiptAccessGuard } from "./booking-receipt-access.guard";
import { BookingReceiptThrottlerGuard } from "./booking-receipt-throttler.guard";
import { BookingUpdateService } from "./booking-update.service";
import { IdempotencyKey } from "./decorators/idempotency-key.decorator";
import { ValidatedBookingBody } from "./decorators/validated-booking-body.decorator";
import { type CancelBookingBodyDto, cancelBookingBodySchema } from "./dto/cancel-booking.dto";
import type { CreateBookingInput } from "./dto/create-booking.dto";
import {
  bookingIdParamSchema,
  type CreateExtensionBodyDto,
  createExtensionBodySchema,
} from "./dto/create-extension.dto";
import {
  type BookingPaymentStatusQueryDto,
  bookingPaymentStatusQuerySchema,
} from "./dto/get-booking-payment-status.dto";
import {
  type GuestBookingAccessQueryDto,
  type GuestBookingAccessRequestDto,
  guestBookingAccessQuerySchema,
  guestBookingAccessRequestSchema,
} from "./dto/guest-booking-access.dto";
import { type PricingPreviewBodyDto, pricingPreviewBodySchema } from "./dto/pricing-preview.dto";
import { type UpdateBookingBodyDto, updateBookingBodySchema } from "./dto/update-booking.dto";
import { GuestBookingAccessService } from "./guest-booking-access.service";
import { createGuestPhoneVerificationToken } from "./guest-phone-verification-token.helper";

/**
 * Controller for booking-related API endpoints.
 *
 * Supports both authenticated users and guest bookings on the same endpoint.
 * The OptionalSessionGuard makes the session optional - if a valid session exists,
 * the user is attached to the request; otherwise, the request proceeds as a guest.
 */
@Controller("api/bookings")
export class BookingController {
  constructor(
    private readonly bookingCreationService: BookingCreationService,
    private readonly bookingExtensionService: BookingExtensionService,
    private readonly bookingPricingPreviewService: BookingPricingPreviewService,
    private readonly bookingReadService: BookingReadService,
    private readonly bookingReceiptService: BookingReceiptService,
    private readonly bookingUpdateService: BookingUpdateService,
    private readonly bookingCancellationService: BookingCancellationService,
    private readonly guestBookingAccessService: GuestBookingAccessService,
    private readonly phoneVerificationService: PhoneVerificationService,
    private readonly configService: ConfigService<EnvConfig, true>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(BookingController.name);
  }

  @Post("guest-phone-verifications")
  @Header("Cache-Control", "no-store")
  @UseGuards(VerificationThrottlerGuard)
  sendGuestPhoneVerification(
    @Req() request: Request,
    @ZodBody(sendPhoneVerificationSchema) body: SendPhoneVerificationDto,
  ) {
    return this.phoneVerificationService.sendCode(
      this.guestPhoneSubject(request),
      body.phoneNumber,
    );
  }

  @Post("guest-phone-verification-checks")
  @Header("Cache-Control", "no-store")
  @UseGuards(VerificationThrottlerGuard)
  async checkGuestPhoneVerification(
    @Req() request: Request,
    @ZodBody(checkPhoneVerificationSchema) body: CheckPhoneVerificationDto,
  ) {
    const result = await this.phoneVerificationService.checkCode(
      this.guestPhoneSubject(request),
      body.phoneNumber,
      body.code,
    );
    return {
      ...result,
      verificationToken: createGuestPhoneVerificationToken(
        body.phoneNumber,
        this.configService.get("HMAC_KEY", { infer: true }),
      ),
    };
  }

  private guestPhoneSubject(request: Request): string {
    const client = readClientRequest(
      request.headers,
      this.configService.get("EDGE_CLIENT_SECRET", { infer: true }),
    );
    return `guest-booking:${client.ipAddress ?? request.ip ?? "unknown"}`;
  }

  /**
   * Create a new booking.
   *
   * Supports both authenticated users and guests:
   * - Authenticated users: session is validated, user info from profile
   * - Guests: no session required, must provide guestEmail, guestName, guestPhone
   *
   * The @ValidatedBookingBody decorator automatically selects the correct schema
   * (createBookingSchema vs createGuestBookingSchema) based on authentication status.
   *
   * @returns Booking ID and checkout URL for payment
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(ClientIpThrottlerGuard, OptionalSessionGuard)
  @Throttle({
    default: {
      limit: BOOKING_CREATION_THROTTLE_LIMIT,
      ttl: BOOKING_CREATION_THROTTLE_TTL_MS,
    },
  })
  async createBooking(
    @ValidatedBookingBody() booking: CreateBookingInput,
    @CurrentUser() sessionUser: AuthSession["user"] | null,
    @IdempotencyKey() idempotencyKey: string,
    @Res({ passthrough: true }) response: Response,
    @Req() request?: Request,
  ): Promise<CreateBookingResponse> {
    try {
      return await this.bookingCreationService.createBooking({
        input: booking,
        sessionUser,
        idempotencyKey,
        requestHeaders: request?.headers,
      });
    } catch (error) {
      if (error instanceof BookingRequestInProgressException) {
        response.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      throw error;
    }
  }

  @Post(":bookingId/extensions")
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(SessionGuard)
  async createExtension(
    @ZodParam("bookingId", bookingIdParamSchema) bookingId: string,
    @ZodBody(createExtensionBodySchema) body: CreateExtensionBodyDto,
    @CurrentUser() sessionUser: AuthSession["user"] | null | undefined,
    @IdempotencyKey() idempotencyKey: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreateExtensionResponse> {
    if (!sessionUser) {
      throw new UnauthorizedException("Invalid or expired session");
    }
    try {
      return await this.bookingExtensionService.createExtension(
        bookingId,
        body,
        sessionUser,
        idempotencyKey,
      );
    } catch (error) {
      if (error instanceof ExtensionRequestInProgressException) {
        response.setHeader("Retry-After", String(error.retryAfterSeconds));
      }
      throw error;
    }
  }

  @Post("pricing-preview")
  @HttpCode(HttpStatus.OK)
  @UseGuards(OptionalSessionGuard, ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async getPricingPreview(
    @ZodBody(pricingPreviewBodySchema) body: PricingPreviewBodyDto,
    @CurrentUser() sessionUser: AuthSession["user"] | null,
    @Req() request?: Pick<Request, "headers">,
  ) {
    const traffic = classifyAgentTraffic(request?.headers?.["user-agent"]);
    if (!sessionUser && traffic.category !== "browser" && traffic.category !== "unknown") {
      this.logger.info(
        {
          event: "public_discovery.pricing_preview",
          trafficCategory: traffic.category,
          agentName: traffic.agentName,
          bookingType: body.bookingType,
        },
        "Anonymous pricing preview request from automated client",
      );
    }
    return this.bookingPricingPreviewService.preview(body, sessionUser);
  }

  @Get()
  @UseGuards(SessionGuard)
  async getBookingsByStatus(@CurrentUser() sessionUser: AuthSession["user"]) {
    return this.bookingReadService.getBookingsByStatus(sessionUser.id);
  }

  @Get("payment-status")
  @UseGuards(OptionalSessionGuard)
  async getBookingPaymentStatus(
    @ZodQuery(bookingPaymentStatusQuerySchema) query: BookingPaymentStatusQueryDto,
    @CurrentUser() sessionUser: AuthSession["user"] | null,
    @Headers("x-payment-status-token") paymentStatusToken?: string,
  ) {
    return this.bookingReadService.getBookingPaymentStatus(query, sessionUser, paymentStatusToken);
  }

  @Post("guest-access")
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 10 * 60_000 } })
  requestGuestBookingAccess(
    @ZodBody(guestBookingAccessRequestSchema) body: GuestBookingAccessRequestDto,
  ): Promise<GuestBookingAccessRequestResponse> {
    return this.guestBookingAccessService.requestAccess(body);
  }

  @Get("guest-access")
  @Header("Cache-Control", "no-store")
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  getGuestBooking(
    @ZodQuery(guestBookingAccessQuerySchema) query: GuestBookingAccessQueryDto,
  ): Promise<GuestBookingDetailsResponse> {
    return this.guestBookingAccessService.getBooking(query);
  }

  @Get(":bookingId/receipt")
  @UseGuards(BookingReceiptAccessGuard, BookingReceiptThrottlerGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async getBookingReceipt(
    @ZodParam("bookingId", bookingIdParamSchema) bookingId: string,
    @CurrentUser() sessionUser: AuthSession["user"] | null,
    @Headers("x-guest-booking-token") guestToken: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const receipt = await this.bookingReceiptService.generateReceipt(
      bookingId,
      sessionUser,
      guestToken,
    );
    response.setHeader("Content-Type", "application/pdf");
    response.setHeader("Content-Disposition", `attachment; filename="${receipt.fileName}"`);
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Content-Length", receipt.buffer.length.toString());
    response.send(receipt.buffer);
  }

  @Get(":bookingId")
  @UseGuards(SessionGuard)
  async getBookingById(
    @ZodParam("bookingId", bookingIdParamSchema) bookingId: string,
    @CurrentUser() sessionUser: AuthSession["user"],
  ) {
    return this.bookingReadService.getBookingById(bookingId, sessionUser);
  }

  @Patch(":bookingId")
  @UseGuards(SessionGuard)
  async updateBooking(
    @ZodParam("bookingId", bookingIdParamSchema) bookingId: string,
    @ZodBody(updateBookingBodySchema) body: UpdateBookingBodyDto,
    @CurrentUser() sessionUser: AuthSession["user"],
  ) {
    return this.bookingUpdateService.updateBooking(bookingId, sessionUser.id, body);
  }

  @Patch(":bookingId/cancel")
  @UseGuards(SessionGuard)
  async cancelBooking(
    @ZodParam("bookingId", bookingIdParamSchema) bookingId: string,
    @ZodBody(cancelBookingBodySchema) body: CancelBookingBodyDto,
    @CurrentUser() sessionUser: AuthSession["user"],
  ) {
    return this.bookingCancellationService.cancelBooking(
      bookingId,
      sessionUser.id,
      body.reason ?? "User requested cancellation",
    );
  }
}
