import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { BookingStatus, PaymentAttemptStatus, PaymentStatus, type Prisma } from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import { toLogError } from "../../common/logging/error-logging.helper";
import type { AuthSession } from "../auth/guards/session.guard";
import {
  BOOKING_PAYMENT_SESSION_DURATION_MINUTES,
  BOOKING_PAYMENT_SESSION_DURATION_MS,
} from "../booking/booking.const";
import type { BookingPaymentStatusResponse } from "../booking/booking.interface";
import { BookingReadService } from "../booking/booking-read.service";
import { ExtensionReservationService } from "../booking/extension-reservation.service";
import { DatabaseService } from "../database/database.service";
import type { PaymentIntentResponse, RefundResponse } from "../flutterwave/flutterwave.interface";
import { FlutterwaveService } from "../flutterwave/flutterwave.service";
import { BookingReservationExpirationService } from "./booking-reservation-expiration.service";
import { ChargeCompletedHandler } from "./charge-completed.handler";
import type { ConfirmBookingPaymentDto } from "./dto/confirm-booking-payment.dto";
import type { ConfirmExtensionPaymentDto } from "./dto/confirm-extension-payment.dto";
import type { InitializePaymentDto } from "./dto/initialize-payment.dto";
import type { ReconcileBookingExpirationDto } from "./dto/reconcile-booking-expiration.dto";
import type { RefundPaymentDto } from "./dto/refund-payment.dto";
import {
  PaymentAccessForbiddenException,
  PaymentAmountMismatchException,
  PaymentBookingNotFoundException,
  PaymentEntityAccessForbiddenException,
  PaymentEntityAlreadyPaidException,
  PaymentEntityNotPayableException,
  PaymentExtensionNotFoundException,
  PaymentNotFoundException,
  RefundAmountExceedsChargeException,
  RefundChargedAmountMissingException,
  RefundDomainStateMismatchException,
  RefundPaymentNotSuccessfulException,
  RefundProviderIdMissingException,
  RefundProviderReferenceMissingException,
  RefundReconciliationRequiredException,
  RefundReservationConflictException,
} from "./payment.error";
import type { PaymentStatusResponse, UserInfo } from "./payment.interface";
import { RefundFinalizationService } from "./refund-finalization.service";

const refundPaymentSelect = {
  id: true,
  txRef: true,
  bookingId: true,
  extensionId: true,
  status: true,
  amountCharged: true,
  flutterwaveTransactionId: true,
  refundIdempotencyKey: true,
  booking: { select: { userId: true, status: true, paymentStatus: true } },
  extension: {
    select: {
      status: true,
      paymentStatus: true,
      bookingLeg: { select: { booking: { select: { userId: true, status: true } } } },
    },
  },
} satisfies Prisma.PaymentSelect;

type RefundablePayment = Prisma.PaymentGetPayload<{ select: typeof refundPaymentSelect }>;

@Injectable()
export class PaymentApiService {
  constructor(
    private readonly flutterwaveService: FlutterwaveService,
    private readonly databaseService: DatabaseService,
    private readonly refundFinalizationService: RefundFinalizationService,
    private readonly bookingReadService: BookingReadService,
    private readonly chargeCompletedHandler: ChargeCompletedHandler,
    private readonly bookingReservationExpirationService: BookingReservationExpirationService,
    private readonly extensionReservationService: ExtensionReservationService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(PaymentApiService.name);
  }

  async confirmBookingPayment(
    dto: ConfirmBookingPaymentDto,
    sessionUser: AuthSession["user"] | null,
    paymentStatusToken?: string,
  ): Promise<BookingPaymentStatusResponse> {
    const query = { bookingId: dto.bookingId, txRef: dto.txRef };
    const current = await this.bookingReadService.getBookingPaymentStatus(
      query,
      sessionUser,
      paymentStatusToken,
    );
    if (current.lifecycleState === "CONFIRMED") return current;

    await this.chargeCompletedHandler.confirmByTransactionId(dto.txRef, dto.transactionId);
    return this.bookingReadService.getBookingPaymentStatus(query, sessionUser, paymentStatusToken);
  }

  async confirmExtensionPayment(
    dto: ConfirmExtensionPaymentDto,
    userId: string,
  ): Promise<PaymentStatusResponse> {
    const current = await this.getPaymentStatus(dto.txRef, userId);
    if (current.extension?.id !== dto.extensionId) {
      throw new PaymentExtensionNotFoundException(dto.extensionId);
    }
    if (
      current.status === PaymentAttemptStatus.SUCCESSFUL &&
      current.extension.status === "ACTIVE"
    ) {
      return current;
    }

    await this.chargeCompletedHandler.confirmByTransactionId(dto.txRef, dto.transactionId);
    return this.getPaymentStatus(dto.txRef, userId);
  }

  async reconcileBookingExpiration(
    dto: ReconcileBookingExpirationDto,
    sessionUser: AuthSession["user"] | null,
    paymentStatusToken?: string,
  ): Promise<BookingPaymentStatusResponse> {
    const query = { bookingId: dto.bookingId, txRef: dto.txRef };
    const current = await this.bookingReadService.getBookingPaymentStatus(
      query,
      sessionUser,
      paymentStatusToken,
    );
    if (
      current.lifecycleState === "CONFIRMED" ||
      current.lifecycleState === "CANCELLED" ||
      current.lifecycleState === "EXPIRED"
    ) {
      return current;
    }

    await this.bookingReservationExpirationService.reconcileExpiredReservation(dto.bookingId);
    return this.bookingReadService.getBookingPaymentStatus(query, sessionUser, paymentStatusToken);
  }

  /**
   * Initialize a payment for a booking or extension.
   */
  async initializePayment(
    dto: InitializePaymentDto,
    user: UserInfo,
  ): Promise<PaymentIntentResponse> {
    this.logger.info(
      {
        type: dto.type,
        entityId: dto.entityId,
        userId: user.id,
      },
      "Initializing payment",
    );

    // Validate entity and get server-side amount
    const serverAmount = await this.validateEntityForPayment(dto.type, dto.entityId, user.id);

    // Reject if client-supplied amount doesn't match server-side amount
    if (dto.amount !== serverAmount) {
      this.logger.warn(
        {
          clientAmount: dto.amount,
          serverAmount,
          type: dto.type,
          entityId: dto.entityId,
        },
        "Payment amount mismatch",
      );

      throw new PaymentAmountMismatchException(serverAmount, dto.amount);
    }

    const paymentReference = `${dto.type}_${dto.entityId}`;
    if (dto.type === "booking") {
      await this.claimBookingPaymentSession(dto.entityId, paymentReference);
    } else {
      const claimed = await this.extensionReservationService.claimPaymentSession(
        dto.entityId,
        user.id,
        paymentReference,
      );
      if (!claimed) {
        throw new PaymentEntityNotPayableException(
          "extension",
          dto.entityId,
          "payment session is already initialized or no longer available",
        );
      }
    }

    // Create payment intent with Flutterwave using server-validated amount.
    // Booking claims remain persisted when the provider outcome is uncertain so
    // expiration reconciliation can verify the deterministic reference.
    const paymentIntent = await this.flutterwaveService.createPaymentIntent({
      amount: serverAmount,
      customer: {
        email: user.email,
        name: user.name || undefined,
      },
      callbackUrl: dto.callbackUrl,
      transactionType: dto.type === "booking" ? "booking_creation" : "booking_extension",
      idempotencyKey: paymentReference,
      metadata: {
        type: dto.type,
        entityId: dto.entityId,
        userId: user.id,
      },
      sessionDurationMinutes: BOOKING_PAYMENT_SESSION_DURATION_MINUTES,
    });

    this.logger.info(
      {
        paymentIntentId: paymentIntent.paymentIntentId,
        type: dto.type,
        entityId: dto.entityId,
      },
      "Payment intent created",
    );

    return paymentIntent;
  }

  private async claimBookingPaymentSession(
    bookingId: string,
    paymentReference: string,
  ): Promise<void> {
    const { count } = await this.databaseService.booking.updateMany({
      where: {
        id: bookingId,
        status: {
          notIn: [BookingStatus.EXPIRED, BookingStatus.CANCELLED, BookingStatus.REJECTED],
        },
        paymentStatus: PaymentStatus.UNPAID,
        paymentIntent: null,
        paymentSessionExpiresAt: null,
      },
      data: {
        paymentIntent: paymentReference,
        paymentSessionExpiresAt: new Date(Date.now() + BOOKING_PAYMENT_SESSION_DURATION_MS),
      },
    });

    if (count === 0) {
      throw new PaymentEntityNotPayableException(
        "booking",
        bookingId,
        "payment session is already initialized",
      );
    }
  }

  /**
   * Get payment status by transaction reference.
   */
  async getPaymentStatus(txRef: string, userId: string): Promise<PaymentStatusResponse> {
    const payment = await this.databaseService.payment.findFirst({
      where: { txRef },
      include: {
        booking: { select: { id: true, status: true, userId: true } },
        extension: {
          select: {
            id: true,
            status: true,
            bookingLeg: { select: { booking: { select: { userId: true } } } },
          },
        },
      },
    });

    if (!payment) {
      const extension = await this.databaseService.extension.findFirst({
        where: { paymentIntent: txRef },
        select: {
          id: true,
          status: true,
          totalAmount: true,
          bookingLeg: { select: { booking: { select: { userId: true } } } },
        },
      });
      if (!extension) {
        throw new PaymentNotFoundException(txRef);
      }
      if (extension.bookingLeg.booking.userId !== userId) {
        throw new PaymentAccessForbiddenException(extension.id, "view");
      }
      return {
        txRef,
        status: PaymentAttemptStatus.PENDING,
        amountExpected: extension.totalAmount.toNumber(),
        amountCharged: null,
        confirmedAt: null,
        extension: { id: extension.id, status: extension.status },
      };
    }

    // Verify user owns this payment
    const ownerId = payment.booking?.userId || payment.extension?.bookingLeg?.booking?.userId;
    if (ownerId !== userId) {
      throw new PaymentAccessForbiddenException(payment.id, "view");
    }

    return {
      txRef: payment.txRef,
      status: payment.status,
      amountExpected: payment.amountExpected.toNumber(),
      amountCharged: payment.amountCharged?.toNumber() ?? null,
      confirmedAt: payment.confirmedAt,
      booking: payment.booking
        ? { id: payment.booking.id, status: payment.booking.status }
        : undefined,
      extension: payment.extension
        ? { id: payment.extension.id, status: payment.extension.status }
        : undefined,
    };
  }

  /**
   * Initiate a refund for a payment.
   * Only the booking/extension owner can request a refund.
   */
  async initiateRefund(
    txRef: string,
    dto: RefundPaymentDto,
    userId: string,
  ): Promise<RefundResponse> {
    this.logger.info(
      { txRef, amount: dto.amount, reason: dto.reason, userId },
      "Initiating refund",
    );

    const payment = await this.fetchPaymentForRefund(txRef);
    this.validateRefundEligibility(payment, userId, dto.amount);

    const idempotencyKey = this.getRefundIdempotencyKey(payment);

    await this.reserveRefund(payment, dto.amount, idempotencyKey);

    // Safe: validateRefundEligibility ensures flutterwaveTransactionId exists
    const transactionId = payment.flutterwaveTransactionId;

    return this.executeRefund(txRef, payment.id, transactionId, dto.amount, idempotencyKey);
  }

  async processRefundsForCancelledBooking(bookingId: string): Promise<void> {
    const booking = await this.databaseService.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, status: true },
    });

    if (!booking || booking.status !== BookingStatus.CANCELLED) {
      this.logger.warn(
        { bookingId, status: booking?.status ?? null },
        "Skipping automatic refund because booking is missing or not cancelled",
      );
      return;
    }

    const payments = await this.databaseService.payment.findMany({
      where: {
        status: PaymentAttemptStatus.SUCCESSFUL,
        OR: [
          { bookingId },
          {
            extension: {
              bookingLeg: { bookingId },
              paymentStatus: {
                in: [PaymentStatus.PAID, PaymentStatus.REFUND_PROCESSING],
              },
            },
          },
        ],
      },
      orderBy: { initiatedAt: "asc" },
      select: refundPaymentSelect,
    });

    if (payments.length === 0) {
      this.logger.info(
        { bookingId },
        "No successful refundable payments remain for cancelled booking",
      );
      return;
    }

    let retryableError: unknown = null;

    for (const payment of payments) {
      if (
        (!payment.bookingId && !payment.extensionId) ||
        (payment.bookingId && payment.extensionId)
      ) {
        await this.refundFinalizationService.requestManualReview({
          paymentId: payment.id,
          reason:
            "Automatic refund skipped: payment must reference exactly one booking or extension",
        });
        continue;
      }

      if (
        !payment.amountCharged ||
        payment.amountCharged.lte(0) ||
        !payment.flutterwaveTransactionId
      ) {
        await this.refundFinalizationService.requestManualReview({
          paymentId: payment.id,
          reason:
            "Automatic refund skipped: payment is missing charged amount or Flutterwave transaction ID",
        });
        continue;
      }

      const amount = payment.amountCharged.toNumber();
      const idempotencyKey = this.getRefundIdempotencyKey(payment);

      try {
        await this.reserveRefund(payment, amount, idempotencyKey);
      } catch (error) {
        if (error instanceof RefundReservationConflictException) {
          this.logger.info(
            { bookingId, paymentId: payment.id, txRef: payment.txRef },
            "Refund already reserved by another worker or request",
          );
          continue;
        }
        if (error instanceof RefundDomainStateMismatchException) {
          await this.refundFinalizationService.requestManualReview({
            paymentId: payment.id,
            reason: "Automatic refund failed domain state check during reservation",
          });
          continue;
        }
        retryableError ??= error;
        this.logger.error(
          { bookingId, paymentId: payment.id, txRef: payment.txRef, err: toLogError(error) },
          "Failed to reserve automatic refund for cancelled booking",
        );
        continue;
      }

      try {
        await this.executeRefund(
          payment.txRef,
          payment.id,
          payment.flutterwaveTransactionId,
          amount,
          idempotencyKey,
        );
      } catch (error) {
        this.logger.error(
          { bookingId, paymentId: payment.id, txRef: payment.txRef, err: toLogError(error) },
          "Automatic refund execution resulted in uncertain provider state",
        );
      }
    }

    if (retryableError) {
      throw retryableError;
    }
  }

  private async fetchPaymentForRefund(txRef: string): Promise<RefundablePayment> {
    const payment = await this.databaseService.payment.findFirst({
      where: { txRef },
      select: refundPaymentSelect,
    });

    if (!payment) {
      throw new PaymentNotFoundException(txRef);
    }

    return payment;
  }

  private validateRefundEligibility(
    payment: Awaited<ReturnType<typeof this.fetchPaymentForRefund>>,
    userId: string,
    refundAmount: number,
  ): void {
    const ownerId = payment.booking?.userId || payment.extension?.bookingLeg?.booking?.userId;
    if (ownerId !== userId) {
      throw new PaymentAccessForbiddenException(payment.id, "refund");
    }

    if (payment.status === "REFUND_ERROR") {
      throw new RefundReconciliationRequiredException(payment.id);
    }

    if (payment.status !== "SUCCESSFUL") {
      throw new RefundPaymentNotSuccessfulException(payment.id, payment.status);
    }

    if (!payment.amountCharged) {
      throw new RefundChargedAmountMissingException(payment.id);
    }

    if (refundAmount > payment.amountCharged.toNumber()) {
      throw new RefundAmountExceedsChargeException(
        payment.id,
        refundAmount,
        payment.amountCharged.toNumber(),
      );
    }

    if (!payment.flutterwaveTransactionId) {
      throw new RefundProviderReferenceMissingException(payment.id);
    }

    if (
      (!payment.bookingId && !payment.extensionId) ||
      (payment.bookingId && payment.extensionId)
    ) {
      throw new RefundDomainStateMismatchException(payment.id);
    }

    if (
      payment.bookingId &&
      (payment.booking?.status !== BookingStatus.CANCELLED ||
        payment.booking.paymentStatus !== PaymentStatus.REFUND_PROCESSING)
    ) {
      throw new RefundDomainStateMismatchException(payment.id);
    }

    if (payment.extensionId) {
      const isRefundProcessing =
        payment.extension?.paymentStatus === PaymentStatus.REFUND_PROCESSING;
      const isCancelledPaidExtension =
        payment.extension?.paymentStatus === PaymentStatus.PAID &&
        (payment.extension.status === "CANCELLED" ||
          payment.extension.bookingLeg?.booking?.status === BookingStatus.CANCELLED);

      if (!isRefundProcessing && !isCancelledPaidExtension) {
        throw new RefundDomainStateMismatchException(payment.id);
      }
    }
  }

  private getRefundIdempotencyKey(
    payment: Awaited<ReturnType<typeof this.fetchPaymentForRefund>>,
  ): string {
    return `refund_${payment.id}_${randomUUID()}`;
  }

  /**
   * Reserve the refund and persist the idempotency key to prevent concurrent duplicate requests.
   * CRITICAL: Match ONLY the status we observed when deciding the idempotency key strategy.
   */
  private async reserveRefund(
    payment: Awaited<ReturnType<typeof this.fetchPaymentForRefund>>,
    amount: number,
    idempotencyKey: string,
  ): Promise<void> {
    const reserved = await this.databaseService.$transaction(async (tx) => {
      const { count } = await tx.payment.updateMany({
        where: {
          id: payment.id,
          status: "SUCCESSFUL",
        },
        data: {
          status: "REFUND_PROCESSING",
          refundIdempotencyKey: idempotencyKey,
          refundRequestedAmount: amount,
          refundRequestedAt: new Date(),
          refundReconciliationAttempts: 0,
          refundVerificationFailures: 0,
          refundManualReviewNotifiedAt: null,
        },
      });

      if (count === 0) {
        return false;
      }

      if (payment.bookingId) {
        const bookingUpdate = await tx.booking.updateMany({
          where: {
            id: payment.bookingId,
            status: BookingStatus.CANCELLED,
            paymentStatus: PaymentStatus.REFUND_PROCESSING,
          },
          data: { paymentStatus: PaymentStatus.REFUND_PROCESSING },
        });

        if (bookingUpdate.count === 0) {
          throw new RefundDomainStateMismatchException(payment.id);
        }
      } else if (payment.extensionId) {
        const extensionUpdate = await tx.extension.updateMany({
          where: {
            id: payment.extensionId,
            OR: [
              { paymentStatus: PaymentStatus.REFUND_PROCESSING },
              {
                paymentStatus: PaymentStatus.PAID,
                status: "CANCELLED",
              },
              {
                paymentStatus: PaymentStatus.PAID,
                bookingLeg: {
                  booking: { status: BookingStatus.CANCELLED },
                },
              },
            ],
          },
          data: { paymentStatus: PaymentStatus.REFUND_PROCESSING },
        });

        if (extensionUpdate.count === 0) {
          throw new RefundDomainStateMismatchException(payment.id);
        }
      }

      return true;
    });

    if (!reserved) {
      throw new RefundReservationConflictException(payment.id);
    }
  }

  private async executeRefund(
    txRef: string,
    paymentId: string,
    transactionId: string,
    amount: number,
    idempotencyKey: string,
  ): Promise<RefundResponse> {
    let refundResult: RefundResponse;

    try {
      refundResult = await this.flutterwaveService.initiateRefund({
        transactionId,
        amount,
        callbackUrl: this.flutterwaveService.getWebhookUrl("/api/payments/webhook/flutterwave"),
        idempotencyKey,
      });
    } catch (error) {
      await this.markRefundUncertain(txRef, paymentId, idempotencyKey, error);
      throw error;
    }

    try {
      await this.handleRefundResult(txRef, paymentId, amount, idempotencyKey, refundResult);
    } catch (error) {
      await this.markRefundUncertain(txRef, paymentId, idempotencyKey, error, refundResult);
      throw error;
    }
    return refundResult;
  }

  private async markRefundUncertain(
    txRef: string,
    paymentId: string,
    idempotencyKey: string,
    error: unknown,
    refundResult?: RefundResponse,
  ): Promise<void> {
    const providerData =
      refundResult?.success && refundResult.refundId != null
        ? {
            refundProviderId: String(refundResult.refundId),
            refundProviderStatus: refundResult.status?.trim() || "unknown",
            refundLastCheckedAt: new Date(),
          }
        : {};

    await this.databaseService.payment.updateMany({
      where: {
        id: paymentId,
        status: "REFUND_PROCESSING",
      },
      data: {
        status: "REFUND_ERROR",
        ...providerData,
      },
    });

    this.logger.error(
      {
        txRef,
        paymentId,
        idempotencyKey,
        err: toLogError(error),
      },
      "Refund outcome is uncertain and requires reconciliation",
    );
  }

  private async handleRefundResult(
    txRef: string,
    paymentId: string,
    amount: number,
    idempotencyKey: string,
    refundResult: RefundResponse,
  ): Promise<void> {
    if (refundResult.success) {
      if (refundResult.refundId == null) {
        throw new RefundProviderIdMissingException(paymentId);
      }

      const providerStatus = refundResult.status?.trim() || "unknown";
      await this.databaseService.payment.updateMany({
        where: {
          id: paymentId,
          status: "REFUND_PROCESSING",
        },
        data: {
          refundProviderId: String(refundResult.refundId),
          refundProviderStatus: providerStatus,
          refundLastCheckedAt: new Date(),
        },
      });

      this.logger.info(
        {
          txRef,
          refundId: refundResult.refundId,
        },
        "Refund initiated successfully",
      );
      return;
    }

    await this.refundFinalizationService.finalize({
      paymentId,
      refundId: `idempotency:${idempotencyKey}`,
      status: "REFUND_FAILED",
      amount,
      failureReason: refundResult.error || "Flutterwave rejected refund",
    });

    this.logger.warn(
      {
        txRef,
        error: refundResult.error,
      },
      "Refund request rejected by provider",
    );
  }

  /**
   * Booking statuses that should block payment initialization.
   * EXPIRED, CANCELLED, and REJECTED bookings cannot be paid for.
   */
  private static readonly UNPAYABLE_BOOKING_STATUSES = [
    "EXPIRED",
    "CANCELLED",
    "REJECTED",
  ] as const;

  /**
   * Extension statuses that should block payment initialization.
   * CANCELLED and REJECTED extensions cannot be paid for.
   */
  private static readonly UNPAYABLE_EXTENSION_STATUSES = ["CANCELLED", "REJECTED"] as const;

  /**
   * Validates that an entity exists, belongs to the user, and is eligible for payment.
   * Returns the authoritative server-side amount for the entity.
   */
  private async validateEntityForPayment(
    type: "booking" | "extension",
    entityId: string,
    userId: string,
  ): Promise<number> {
    return type === "booking"
      ? this.validateBookingForPayment(entityId, userId)
      : this.validateExtensionForPayment(entityId, userId);
  }

  /**
   * Validates a booking exists, belongs to the user, and is eligible for payment.
   * Returns the authoritative server-side amount.
   */
  private async validateBookingForPayment(entityId: string, userId: string): Promise<number> {
    const booking = await this.databaseService.booking.findUnique({
      where: { id: entityId },
      select: {
        id: true,
        userId: true,
        status: true,
        paymentStatus: true,
        totalAmount: true,
        paymentIntent: true,
        paymentSessionExpiresAt: true,
      },
    });

    if (!booking) {
      throw new PaymentBookingNotFoundException(entityId);
    }

    if (booking.userId !== userId) {
      throw new PaymentEntityAccessForbiddenException("booking", entityId);
    }

    if (this.isUnpayableBookingStatus(booking.status)) {
      throw new PaymentEntityNotPayableException(
        "booking",
        entityId,
        `status is ${booking.status.toLowerCase()}`,
      );
    }

    if (booking.paymentStatus === PaymentStatus.PAID) {
      throw new PaymentEntityAlreadyPaidException("booking", entityId);
    }

    if (booking.paymentStatus !== PaymentStatus.UNPAID) {
      throw new PaymentEntityNotPayableException(
        "booking",
        entityId,
        `payment status is ${booking.paymentStatus.toLowerCase()}`,
      );
    }
    const paymentSessionExpiresAt: Date | null = booking.paymentSessionExpiresAt;
    if (paymentSessionExpiresAt && paymentSessionExpiresAt <= new Date()) {
      throw new PaymentEntityNotPayableException(
        "booking",
        entityId,
        "payment session has expired",
      );
    }
    if (booking.paymentIntent) {
      throw new PaymentEntityNotPayableException(
        "booking",
        entityId,
        "payment session is already initialized",
      );
    }

    return booking.totalAmount.toNumber();
  }

  /**
   * Validates an extension exists, belongs to the user, and is eligible for payment.
   * Returns the authoritative server-side amount.
   */
  private async validateExtensionForPayment(entityId: string, userId: string): Promise<number> {
    const extension = await this.databaseService.extension.findUnique({
      where: { id: entityId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        totalAmount: true,
        paymentIntent: true,
        paymentSessionExpiresAt: true,
        bookingLeg: { select: { booking: { select: { userId: true, status: true } } } },
      },
    });

    if (!extension) {
      throw new PaymentExtensionNotFoundException(entityId);
    }

    if (extension.bookingLeg.booking.userId !== userId) {
      throw new PaymentEntityAccessForbiddenException("extension", entityId);
    }

    const parentBookingStatus = extension.bookingLeg.booking.status;
    if (this.isUnpayableBookingStatus(parentBookingStatus)) {
      throw new PaymentEntityNotPayableException(
        "extension",
        entityId,
        `parent booking is ${parentBookingStatus.toLowerCase()}`,
      );
    }

    if (this.isUnpayableExtensionStatus(extension.status)) {
      throw new PaymentEntityNotPayableException(
        "extension",
        entityId,
        `status is ${extension.status.toLowerCase()}`,
      );
    }

    if (extension.paymentStatus === PaymentStatus.PAID) {
      throw new PaymentEntityAlreadyPaidException("extension", entityId);
    }

    if (extension.paymentStatus !== PaymentStatus.UNPAID) {
      throw new PaymentEntityNotPayableException(
        "extension",
        entityId,
        `payment status is ${extension.paymentStatus.toLowerCase()}`,
      );
    }
    const paymentSessionExpiresAt: Date | null = extension.paymentSessionExpiresAt;
    if (paymentSessionExpiresAt && paymentSessionExpiresAt <= new Date()) {
      throw new PaymentEntityNotPayableException(
        "extension",
        entityId,
        "payment session has expired",
      );
    }
    if (extension.paymentIntent) {
      throw new PaymentEntityNotPayableException(
        "extension",
        entityId,
        "payment session is already initialized",
      );
    }

    return extension.totalAmount.toNumber();
  }

  /**
   * Checks if a booking status blocks payment.
   */
  private isUnpayableBookingStatus(status: string): boolean {
    return PaymentApiService.UNPAYABLE_BOOKING_STATUSES.includes(
      status as (typeof PaymentApiService.UNPAYABLE_BOOKING_STATUSES)[number],
    );
  }

  /**
   * Checks if an extension status blocks payment.
   */
  private isUnpayableExtensionStatus(status: string): boolean {
    return PaymentApiService.UNPAYABLE_EXTENSION_STATUSES.includes(
      status as (typeof PaymentApiService.UNPAYABLE_EXTENSION_STATUSES)[number],
    );
  }
}
