import {
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ZodBody } from "../../common/decorators/zod-validation.decorator";
import type { EnvConfig } from "../../config/env.config";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { OptionalSessionGuard } from "../auth/guards/optional-session.guard";
import { type AuthSession, SessionGuard } from "../auth/guards/session.guard";
import type { BookingPaymentStatusResponse } from "../booking/booking.interface";
import type { PaymentIntentResponse, RefundResponse } from "../flutterwave/flutterwave.interface";
import {
  type FlutterwaveWebhookPayload,
  flutterwaveWebhookPayloadSchema,
} from "../flutterwave/flutterwave-webhook.schema";
import {
  type ConfirmBookingPaymentDto,
  confirmBookingPaymentSchema,
} from "./dto/confirm-booking-payment.dto";
import {
  type ConfirmExtensionPaymentDto,
  confirmExtensionPaymentSchema,
} from "./dto/confirm-extension-payment.dto";
import { type InitializePaymentDto, initializePaymentSchema } from "./dto/initialize-payment.dto";
import {
  type ReconcileBookingExpirationDto,
  reconcileBookingExpirationSchema,
} from "./dto/reconcile-booking-expiration.dto";
import { type RefundPaymentDto, refundPaymentSchema } from "./dto/refund-payment.dto";
import { FlutterwaveWebhookGuard } from "./guards/flutterwave-webhook.guard";
import { InvalidFlutterwaveWebhookPayloadException } from "./payment.error";
import type { PaymentStatusResponse } from "./payment.interface";
import { PaymentApiService } from "./payment-api.service";
import { PaymentWebhookService } from "./payment-webhook.service";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderPaymentCallbackPage(
  status: unknown,
  whatsappUrl: string | null,
  websiteUrl: string | undefined,
): string {
  const normalizedStatus = typeof status === "string" ? status.trim().toLowerCase() : undefined;
  let heading = "Payment update";
  let message =
    "We are checking your payment status and will send you an update on WhatsApp shortly.";

  if (normalizedStatus === "successful" || normalizedStatus === "completed") {
    heading = "Payment received";
    message =
      "Thank you. We are confirming your payment and will send your booking confirmation on WhatsApp shortly.";
  } else if (normalizedStatus === "cancelled") {
    heading = "Payment cancelled";
    message = "Your payment was cancelled. Return to WhatsApp if you would like to try again.";
  }

  const actions = [
    whatsappUrl ? `<p><a href="${escapeHtml(whatsappUrl)}">Return to WhatsApp</a></p>` : "",
    websiteUrl ? `<p><a href="${escapeHtml(websiteUrl)}">Visit Tripdly</a></p>` : "",
  ]
    .filter(Boolean)
    .join("\n    ");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(heading)}</title>
</head>
<body>
  <main>
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(message)}</p>
    ${actions}
  </main>
</body>
</html>`;
}

@Controller("api/payments")
export class PaymentController {
  constructor(
    private readonly paymentApiService: PaymentApiService,
    private readonly paymentWebhookService: PaymentWebhookService,
    private readonly configService: ConfigService<EnvConfig>,
  ) {}

  /**
   * Browser redirect landing page for Flutterwave checkouts initiated without
   * a web callback URL (e.g. WhatsApp booking agent). Final booking confirmation
   * happens asynchronously via the verified Flutterwave webhook.
   */
  @Get("callback")
  @Header("Content-Type", "text/html; charset=utf-8")
  @Header("Cache-Control", "private, no-store")
  @Header("Referrer-Policy", "no-referrer")
  handlePaymentCallback(@Query("status") status?: unknown): string {
    const whatsappDigits = (
      this.configService.get("WHATSAPP_BUSINESS_NUMBER", { infer: true }) ??
      this.configService.get("TWILIO_WHATSAPP_NUMBER", { infer: true })
    )?.replaceAll(/\D/g, "");
    const whatsappUrl = whatsappDigits ? `https://wa.me/${whatsappDigits}` : null;
    const websiteUrl = this.configService.get("WEBSITE_URL", { infer: true });

    return renderPaymentCallbackPage(status, whatsappUrl, websiteUrl);
  }

  /**
   * Initialize a payment for a booking or extension.
   * Returns a checkout URL that the client should redirect to.
   */
  @Post("initialize")
  @UseGuards(SessionGuard)
  async initializePayment(
    @ZodBody(initializePaymentSchema) dto: InitializePaymentDto,
    @CurrentUser() user: AuthSession["user"],
  ): Promise<PaymentIntentResponse> {
    return this.paymentApiService.initializePayment(dto, {
      id: user.id,
      email: user.email,
      name: user.name,
    });
  }

  /**
   * Get payment status by transaction reference.
   */
  @Get("status/:txRef")
  @UseGuards(SessionGuard)
  async getPaymentStatus(
    @Param("txRef") txRef: string,
    @CurrentUser() user: AuthSession["user"],
  ): Promise<PaymentStatusResponse> {
    return this.paymentApiService.getPaymentStatus(txRef, user.id);
  }

  @Post("booking-confirmation")
  @HttpCode(HttpStatus.OK)
  @UseGuards(OptionalSessionGuard)
  async confirmBookingPayment(
    @ZodBody(confirmBookingPaymentSchema) dto: ConfirmBookingPaymentDto,
    @CurrentUser() sessionUser: AuthSession["user"] | null,
    @Headers("x-payment-status-token") paymentStatusToken?: string,
  ): Promise<BookingPaymentStatusResponse> {
    return this.paymentApiService.confirmBookingPayment(dto, sessionUser, paymentStatusToken);
  }

  @Post("extension-confirmation")
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionGuard)
  async confirmExtensionPayment(
    @ZodBody(confirmExtensionPaymentSchema) dto: ConfirmExtensionPaymentDto,
    @CurrentUser() user: AuthSession["user"],
  ): Promise<PaymentStatusResponse> {
    return this.paymentApiService.confirmExtensionPayment(dto, user.id);
  }

  @Post("booking-expiration")
  @HttpCode(HttpStatus.OK)
  @UseGuards(OptionalSessionGuard)
  async reconcileBookingExpiration(
    @ZodBody(reconcileBookingExpirationSchema) dto: ReconcileBookingExpirationDto,
    @CurrentUser() sessionUser: AuthSession["user"] | null,
    @Headers("x-payment-status-token") paymentStatusToken?: string,
  ): Promise<BookingPaymentStatusResponse> {
    return this.paymentApiService.reconcileBookingExpiration(dto, sessionUser, paymentStatusToken);
  }

  /**
   * Initiate a refund for a payment.
   * Only the booking owner can request a refund (typically when cancelling).
   */
  @Post(":txRef/refund")
  @UseGuards(SessionGuard)
  async initiateRefund(
    @Param("txRef") txRef: string,
    @ZodBody(refundPaymentSchema) dto: RefundPaymentDto,
    @CurrentUser() user: AuthSession["user"],
  ): Promise<RefundResponse> {
    return this.paymentApiService.initiateRefund(txRef, dto, user.id);
  }

  /**
   * Handle Flutterwave webhook events.
   *
   * This endpoint receives webhook notifications from Flutterwave for:
   * - charge.completed: Payment successful
   * - transfer.completed: Payout transfer completed
   * - refund.completed: Refund processed
   *
   * The FlutterwaveWebhookGuard verifies the `verif-hash` header
   * to ensure the request is from Flutterwave.
   *
   * @see https://developer.flutterwave.com/v3.0/docs/webhooks
   */
  @Post("webhook/flutterwave")
  @HttpCode(HttpStatus.OK)
  @UseGuards(FlutterwaveWebhookGuard)
  async handleFlutterwaveWebhook(
    @ZodBody(flutterwaveWebhookPayloadSchema, {
      exceptionFactory: (errors) => new InvalidFlutterwaveWebhookPayloadException(errors),
    })
    payload: FlutterwaveWebhookPayload,
  ): Promise<{ status: string }> {
    await this.paymentWebhookService.handleWebhook(payload);

    // Always return 200 OK to acknowledge receipt
    return { status: "ok" };
  }
}
