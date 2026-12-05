import { HttpStatus, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AxiosError, AxiosInstance } from "axios";
import { PinoLogger } from "nestjs-pino";
import { EnvConfig } from "src/config/env.config";
import { z } from "zod";
import { HttpClientService } from "../http-client/http-client.service";
import {
  FlutterwaveConfig,
  FlutterwaveError,
  FlutterwaveFetchedRefundData,
  FlutterwavePaymentLinkData,
  FlutterwaveRefundData,
  FlutterwaveResponse,
  FlutterwaveTransferData,
  FlutterwaveVerificationData,
  PaymentIntentOptions,
  PaymentIntentResponse,
  PayoutRequest,
  PayoutResponse,
  RefundOptions,
  RefundResponse,
  ResolvedBankAccount,
} from "./flutterwave.interface";

const accountResolutionResponseSchema = z.object({
  status: z.literal("success"),
  data: z.object({
    account_number: z.string().min(1),
    account_name: z.string().min(1),
    bank_code: z.string().optional(),
  }),
});

const bankSchema = z.object({
  code: z.string().trim().min(1),
  name: z.string().trim().min(1),
});
const bankListResponseSchema = z.object({
  status: z.literal("success"),
  data: z.array(bankSchema),
});
const BANK_LIST_TTL_MS = 60 * 60 * 1000;
type NigerianBank = z.infer<typeof bankSchema>;

function stripTrailingPunctuation(value: string): string {
  let message = value;
  while (message.endsWith(".") || message.endsWith("!")) {
    message = message.slice(0, -1);
  }
  return message;
}

@Injectable()
export class FlutterwaveService {
  private readonly config: FlutterwaveConfig;
  private readonly httpClient: AxiosInstance;
  private bankListCache?: { data: NigerianBank[]; expiresAt: number };

  constructor(
    private readonly configService: ConfigService<EnvConfig>,
    private readonly httpClientService: HttpClientService,
    private readonly logger: PinoLogger,
  ) {
    // Environment variables are validated at startup, so we can safely use them
    this.config = {
      secretKey: this.configService.get("FLUTTERWAVE_SECRET_KEY", { infer: true }),
      publicKey: this.configService.get("FLUTTERWAVE_PUBLIC_KEY", { infer: true }),
      baseUrl: this.configService.get("FLUTTERWAVE_BASE_URL", { infer: true }),
      webhookSecret: this.configService.get("FLUTTERWAVE_WEBHOOK_SECRET", { infer: true }),
      webhookUrl: this.configService.get("FLUTTERWAVE_WEBHOOK_URL", { infer: true }),
    };

    this.httpClient = this.httpClientService.createClient({
      baseURL: this.config.baseUrl,
      headers: {
        Authorization: `Bearer ${this.config.secretKey}`,
      },
      serviceName: "Flutterwave",
    });

    this.logger.setContext(FlutterwaveService.name);
    this.logger.info("Flutterwave client initialized successfully");
  }

  async initiatePayout(request: PayoutRequest): Promise<PayoutResponse> {
    const { bankDetails, amount, reference, bookingId, bookingReference } = request;

    const payload = {
      account_bank: bankDetails.bankCode,
      account_number: bankDetails.accountNumber,
      amount: amount,
      narration: `Payout for booking ${bookingReference} - ${bookingId}`,
      currency: "NGN",
      reference: reference,
      callback_url: this.getWebhookUrl("/api/payments/webhook/flutterwave"),
      debit_currency: "NGN",
    };

    try {
      this.logger.info(
        {
          payload: { ...payload, account_number: "***" }, // Mask account number in logs
        },
        "Initiating payout request",
      );

      const { data: response } = await this.httpClient.post<
        FlutterwaveResponse<FlutterwaveTransferData>
      >("/v3/transfers", payload);

      this.logger.info(
        {
          status: response.status,
          message: response.message,
          transferId: response.data?.id,
        },
        "Flutterwave transfer initiation response",
      );

      if (response.status === "success") {
        return {
          success: true,
          data: response.data,
        };
      }

      return {
        success: false,
        data: { message: response.message },
      };
    } catch (error) {
      this.logger.error(
        {
          error: String(error),
          bookingId,
          bookingReference,
        },
        "Failed to initiate payout via Flutterwave",
      );

      const handledError = this.handleError(error, "initiatePayout");

      if (
        handledError.code === "NETWORK_ERROR" ||
        handledError.code === "UNEXPECTED_ERROR" ||
        handledError.statusCode === HttpStatus.CONFLICT ||
        (handledError.statusCode != null &&
          handledError.statusCode >= HttpStatus.INTERNAL_SERVER_ERROR)
      ) {
        throw handledError;
      }

      return {
        success: false,
        data: { message: handledError.message },
      };
    }
  }

  async resolveBankAccount(bankCode: string, accountNumber: string): Promise<ResolvedBankAccount> {
    try {
      const { data } = await this.httpClient.post<unknown>("/v3/accounts/resolve", {
        account_bank: bankCode,
        account_number: accountNumber,
      });
      const parsed = accountResolutionResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw new FlutterwaveError(
          "Flutterwave returned an invalid account resolution response",
          "INVALID_ACCOUNT_RESOLUTION_RESPONSE",
          HttpStatus.BAD_GATEWAY,
        );
      }
      if (
        parsed.data.data.account_number !== accountNumber ||
        (parsed.data.data.bank_code !== undefined && parsed.data.data.bank_code !== bankCode)
      ) {
        throw new FlutterwaveError(
          "Resolved bank account does not match the request",
          "ACCOUNT_RESOLUTION_MISMATCH",
          HttpStatus.BAD_GATEWAY,
        );
      }

      return {
        accountNumber: parsed.data.data.account_number,
        accountName: parsed.data.data.account_name.trim(),
        bankCode: parsed.data.data.bank_code ?? bankCode,
      };
    } catch (error) {
      throw this.handleError(error, "resolveBankAccount");
    }
  }

  async listNigerianBanks() {
    if (this.bankListCache && this.bankListCache.expiresAt > Date.now()) {
      return this.bankListCache.data;
    }

    try {
      const { data } = await this.httpClient.get<unknown>("/v3/banks/NG");
      const parsed = bankListResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw new FlutterwaveError(
          "Flutterwave returned an invalid bank list response",
          "INVALID_BANK_LIST_RESPONSE",
          HttpStatus.BAD_GATEWAY,
        );
      }

      const banks = [...parsed.data.data].sort((left, right) =>
        left.name.localeCompare(right.name),
      );
      this.bankListCache = { data: banks, expiresAt: Date.now() + BANK_LIST_TTL_MS };
      return banks;
    } catch (error) {
      throw this.handleError(error, "listNigerianBanks");
    }
  }

  async findTransferByReference(reference: string): Promise<FlutterwaveTransferData | null> {
    try {
      const { data: response } = await this.httpClient.get<
        FlutterwaveResponse<FlutterwaveTransferData[]>
      >("/v3/transfers", {
        params: { reference },
      });

      return response.data?.find((transfer) => transfer.reference === reference) ?? null;
    } catch (error) {
      throw this.handleError(error, "findTransferByReference");
    }
  }

  async verifyTransaction(
    transactionId: string,
  ): Promise<FlutterwaveResponse<FlutterwaveVerificationData>> {
    try {
      const { data: response } = await this.httpClient.get<
        FlutterwaveResponse<FlutterwaveVerificationData>
      >(`/v3/transactions/${transactionId}/verify`);
      return response;
    } catch (error) {
      this.logger.error(
        {
          error: String(error),
          transactionId,
        },
        "Failed to verify transaction",
      );
      throw this.handleError(error, "verifyTransaction");
    }
  }

  async findTransactionByReference(txRef: string): Promise<FlutterwaveVerificationData | null> {
    try {
      const { data: response } = await this.httpClient.get<
        FlutterwaveResponse<FlutterwaveVerificationData>
      >("/v3/transactions/verify_by_reference", {
        params: { tx_ref: txRef },
      });

      if (response.status === "success" && response.data) {
        return response.data;
      }
      throw new FlutterwaveError(
        response.message || "Unable to verify transaction reference",
        "TRANSACTION_REFERENCE_VERIFICATION_FAILED",
      );
    } catch (error) {
      const handledError = this.handleError(error, "findTransactionByReference");
      if (this.isMissingTransactionReference(handledError)) {
        return null;
      }
      throw handledError;
    }
  }

  private isMissingTransactionReference(error: FlutterwaveError): boolean {
    if (error.statusCode === HttpStatus.NOT_FOUND) return true;
    if (error.statusCode !== HttpStatus.BAD_REQUEST) return false;

    const message = stripTrailingPunctuation(error.message.trim().toLowerCase());
    return (
      message === "no transaction was found for this id" || message === "transaction not found"
    );
  }

  async initiateRefund(options: RefundOptions): Promise<RefundResponse> {
    const { transactionId, amount, callbackUrl, idempotencyKey } = options;

    const payload: Record<string, unknown> = {
      amount,
    };

    if (callbackUrl) {
      payload.callbackurl = callbackUrl;
    }

    try {
      this.logger.info(
        {
          transactionId,
          amount,
          idempotencyKey,
        },
        "Initiating refund",
      );

      const { data: response } = await this.httpClient.post<
        FlutterwaveResponse<FlutterwaveRefundData>
      >(`/v3/transactions/${transactionId}/refund`, payload, {
        headers: {
          "X-Idempotency-Key": idempotencyKey,
        },
      });

      if (response.status === "success" && response.data) {
        this.logger.info(
          {
            transactionId,
            refundId: response.data.id,
            amountRefunded: response.data.amount_refunded,
            status: response.data.status,
          },
          "Refund initiated successfully",
        );

        return {
          success: true,
          refundId: response.data.id,
          amountRefunded: response.data.amount_refunded,
          status: response.data.status,
        };
      }

      return {
        success: false,
        error: response.message || "Failed to initiate refund",
      };
    } catch (error) {
      this.logger.error(
        {
          error: String(error),
          transactionId,
        },
        "Failed to initiate refund",
      );

      // Handle error to extract proper error message and code from HTTP responses
      const handledError = this.handleError(error, "initiateRefund");

      if (
        handledError.code === "NETWORK_ERROR" ||
        handledError.code === "UNEXPECTED_ERROR" ||
        handledError.statusCode === HttpStatus.CONFLICT ||
        (handledError.statusCode != null &&
          handledError.statusCode >= HttpStatus.INTERNAL_SERVER_ERROR)
      ) {
        throw handledError;
      }

      // Return API errors (like "Transaction not found") as failure response
      return {
        success: false,
        error: handledError.message,
      };
    }
  }

  async fetchRefund(refundId: string): Promise<FlutterwaveFetchedRefundData> {
    try {
      const { data: response } = await this.httpClient.get<
        FlutterwaveResponse<FlutterwaveFetchedRefundData>
      >(`/v3/refunds/${refundId}`);
      if (response.status !== "success" || !response.data) {
        throw new FlutterwaveError(
          response.message || "Failed to fetch refund",
          "REFUND_FETCH_FAILED",
        );
      }
      return response.data;
    } catch (error) {
      throw this.handleError(error, "fetchRefund");
    }
  }

  async createPaymentIntent(options: PaymentIntentOptions): Promise<PaymentIntentResponse> {
    const txRef = options.idempotencyKey || crypto.randomUUID();

    const payload = {
      tx_ref: txRef,
      amount: Number(options.amount.toFixed(2)),
      currency: "NGN",
      redirect_url: options.callbackUrl,
      customer: {
        email: options.customer.email,
        name: options.customer.name || "Customer",
        phonenumber: options.customer.phoneNumber,
      },
      meta: { ...options.metadata, tx_ref: txRef },
      customizations: {
        title:
          options.transactionType === "booking_creation" ? "Booking Payment" : "Extension Payment",
        description:
          options.transactionType === "booking_creation"
            ? "Payment for car booking"
            : "Payment for booking extension",
      },
      ...(options.sessionDurationMinutes && {
        configurations: { session_duration: options.sessionDurationMinutes },
      }),
    };

    try {
      this.logger.info(
        {
          txRef,
          amount: options.amount,
          transactionType: options.transactionType,
        },
        "Creating payment intent",
      );

      const { data: response } = await this.httpClient.post<
        FlutterwaveResponse<FlutterwavePaymentLinkData>
      >("/v3/payments", payload);

      if (response.status === "success" && response.data?.link) {
        this.logger.info(
          {
            txRef,
            checkoutUrl: response.data.link,
          },
          "Payment intent created successfully",
        );

        return {
          paymentIntentId: txRef,
          checkoutUrl: response.data.link,
        };
      }

      throw new FlutterwaveError(
        response.message || "Failed to create payment link",
        "PAYMENT_LINK_FAILED",
      );
    } catch (error) {
      this.logger.error(
        {
          error: String(error),
          txRef,
        },
        "Failed to create payment intent",
      );

      if (error instanceof FlutterwaveError) {
        throw error;
      }

      throw this.handleError(error, "createPaymentIntent");
    }
  }

  /**
   * Resolve an API path against the FLUTTERWAVE_WEBHOOK_URL origin.
   * Any path already in the env value is ignored, so both a bare origin and a full
   * webhook URL resolve to the same callback.
   */
  getWebhookUrl(path: string): string {
    return new URL(`/${path.replace(/^\/+/, "")}`, this.config.webhookUrl).toString();
  }

  /**
   * Get the public key for frontend integrations
   */
  getPublicKey(): string {
    return this.config.publicKey;
  }

  private handleError(error: unknown, operation: string): FlutterwaveError {
    // Pass through existing FlutterwaveError instances unchanged
    if (error instanceof FlutterwaveError) {
      return error;
    }

    // Handle network errors (request made but no response)
    if (error instanceof AxiosError && error.request && !error.response) {
      return new FlutterwaveError(
        "Network error: Unable to reach Flutterwave servers",
        "NETWORK_ERROR",
        undefined,
        error.request,
      );
    }

    const errorInfo = this.httpClientService.handleError(error, operation, "Flutterwave");

    // Extract Flutterwave-specific error details if available
    if (error instanceof AxiosError && error.response) {
      const { status, data } = error.response;
      const flutterwaveData = data as { message?: string; data?: { code?: string } };

      return new FlutterwaveError(
        flutterwaveData?.message || errorInfo.message,
        flutterwaveData?.data?.code || errorInfo.code,
        status,
        data,
      );
    }

    return new FlutterwaveError(
      errorInfo.message,
      errorInfo.code || "UNEXPECTED_ERROR",
      errorInfo.status,
      error,
    );
  }
}
