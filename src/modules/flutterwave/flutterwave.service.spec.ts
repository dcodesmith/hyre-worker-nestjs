import { HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, TestingModule } from "@nestjs/testing";
import axios from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import {
  createAxiosErrorWithResponse,
  createMockAxiosInstance,
  createMockHttpClientService,
} from "../http-client/http-client.fixtures";
import { HttpClientService } from "../http-client/http-client.service";
import { FlutterwaveError, PaymentIntentOptions, RefundOptions } from "./flutterwave.interface";
import { FlutterwaveService } from "./flutterwave.service";

describe("FlutterwaveService", () => {
  let service: FlutterwaveService;
  let mockAxiosInstance: ReturnType<typeof createMockAxiosInstance>;

  const mockConfig = {
    FLUTTERWAVE_SECRET_KEY: "test-secret-key",
    FLUTTERWAVE_PUBLIC_KEY: "test-public-key",
    FLUTTERWAVE_BASE_URL: "https://api.flutterwave.com",
    FLUTTERWAVE_WEBHOOK_SECRET: "test-webhook-secret",
    FLUTTERWAVE_WEBHOOK_URL: "https://example.com/webhooks",
  };

  beforeEach(async () => {
    mockAxiosInstance = createMockAxiosInstance();
    const mockHttpClientService = createMockHttpClientService(mockAxiosInstance);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FlutterwaveService,
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) => mockConfig[key as keyof typeof mockConfig]),
          },
        },
        { provide: HttpClientService, useValue: mockHttpClientService },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get<FlutterwaveService>(FlutterwaveService);
  });

  describe("getWebhookUrl", () => {
    it.each([
      "https://api.tripdly.com",
      "https://api.tripdly.com/",
      "https://api.tripdly.com/api/webhook/flutterwave",
    ])("resolves the path against the origin of %s", (webhookUrl) => {
      const config = { ...mockConfig, FLUTTERWAVE_WEBHOOK_URL: webhookUrl };
      const configuredService = new FlutterwaveService(
        { get: (key: string) => config[key as keyof typeof config] } as never,
        createMockHttpClientService(createMockAxiosInstance()) as never,
        { setContext: vi.fn(), info: vi.fn() } as never,
      );

      expect(configuredService.getWebhookUrl("/api/payments/webhook/flutterwave")).toBe(
        "https://api.tripdly.com/api/payments/webhook/flutterwave",
      );
      expect(configuredService.getWebhookUrl("api/payments/webhook/flutterwave")).toBe(
        "https://api.tripdly.com/api/payments/webhook/flutterwave",
      );
      expect(configuredService.getWebhookUrl("//evil.example/hijack")).toBe(
        "https://api.tripdly.com/evil.example/hijack",
      );
    });
  });

  describe("createPaymentIntent", () => {
    const validOptions: PaymentIntentOptions = {
      amount: 10000,
      customer: {
        email: "test@example.com",
        name: "Test User",
        phoneNumber: "08012345678",
      },
      callbackUrl: "https://example.com/callback",
      transactionType: "booking_creation",
      metadata: { bookingId: "booking-123" },
    };

    it("should create payment intent successfully", async () => {
      const mockResponse = {
        data: {
          status: "success",
          message: "Payment link created",
          data: {
            link: "https://checkout.flutterwave.com/v3/hosted/pay/abc123",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      const result = await service.createPaymentIntent(validOptions);

      expect(result).toEqual({
        paymentIntentId: expect.any(String),
        checkoutUrl: "https://checkout.flutterwave.com/v3/hosted/pay/abc123",
      });

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/payments",
        expect.objectContaining({
          amount: 10000,
          currency: "NGN",
          redirect_url: "https://example.com/callback",
          customer: {
            email: "test@example.com",
            name: "Test User",
            phonenumber: "08012345678",
          },
          customizations: {
            title: "Booking Payment",
            description: "Payment for car booking",
          },
        }),
      );
    });

    it("should use provided idempotencyKey as tx_ref", async () => {
      const optionsWithKey: PaymentIntentOptions = {
        ...validOptions,
        idempotencyKey: "custom-tx-ref-123",
      };

      const mockResponse = {
        data: {
          status: "success",
          message: "Payment link created",
          data: {
            link: "https://checkout.flutterwave.com/v3/hosted/pay/abc123",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      const result = await service.createPaymentIntent(optionsWithKey);

      expect(result.paymentIntentId).toBe("custom-tx-ref-123");
      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/payments",
        expect.objectContaining({
          tx_ref: "custom-tx-ref-123",
        }),
      );
    });

    it("should use correct customizations for booking_extension", async () => {
      const extensionOptions: PaymentIntentOptions = {
        ...validOptions,
        transactionType: "booking_extension",
      };

      const mockResponse = {
        data: {
          status: "success",
          message: "Payment link created",
          data: {
            link: "https://checkout.flutterwave.com/v3/hosted/pay/abc123",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      await service.createPaymentIntent(extensionOptions);

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/payments",
        expect.objectContaining({
          customizations: {
            title: "Extension Payment",
            description: "Payment for booking extension",
          },
        }),
      );
    });

    it("should use default customer name when not provided", async () => {
      const optionsWithoutName: PaymentIntentOptions = {
        ...validOptions,
        customer: {
          email: "test@example.com",
        },
      };

      const mockResponse = {
        data: {
          status: "success",
          message: "Payment link created",
          data: {
            link: "https://checkout.flutterwave.com/v3/hosted/pay/abc123",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      await service.createPaymentIntent(optionsWithoutName);

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/payments",
        expect.objectContaining({
          customer: expect.objectContaining({
            name: "Customer",
          }),
        }),
      );
    });

    it("should throw FlutterwaveError when API returns non-success status", async () => {
      const mockResponse = {
        data: {
          status: "error",
          message: "Invalid customer email",
          data: null,
        },
      };

      mockAxiosInstance.post.mockResolvedValue(mockResponse);

      await expect(service.createPaymentIntent(validOptions)).rejects.toMatchObject({
        name: "FlutterwaveError",
        message: "Invalid customer email",
      });
    });

    it("should throw FlutterwaveError when API returns success but no link", async () => {
      const mockResponse = {
        data: {
          status: "success",
          message: "Payment link created",
          data: {},
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      await expect(service.createPaymentIntent(validOptions)).rejects.toThrow(FlutterwaveError);
    });

    it("should handle network errors", async () => {
      const networkError = new axios.AxiosError("Network Error");
      networkError.request = {};
      mockAxiosInstance.post.mockRejectedValue(networkError);

      await expect(service.createPaymentIntent(validOptions)).rejects.toMatchObject({
        name: "FlutterwaveError",
        message: "Network error: Unable to reach Flutterwave servers",
      });
    });

    it("should include metadata in request payload", async () => {
      const optionsWithMetadata: PaymentIntentOptions = {
        ...validOptions,
        metadata: {
          bookingId: "booking-123",
          extensionId: "ext-456",
          userId: "user-789",
        },
      };

      const mockResponse = {
        data: {
          status: "success",
          message: "Payment link created",
          data: {
            link: "https://checkout.flutterwave.com/v3/hosted/pay/abc123",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      await service.createPaymentIntent(optionsWithMetadata);

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/payments",
        expect.objectContaining({
          meta: expect.objectContaining({
            bookingId: "booking-123",
            extensionId: "ext-456",
            userId: "user-789",
          }),
        }),
      );
    });
  });

  describe("verifyTransaction", () => {
    it("should verify transaction successfully", async () => {
      const mockResponse = {
        data: {
          status: "success",
          message: "Transaction verified",
          data: {
            id: 12345,
            tx_ref: "tx-ref-123",
            amount: 10000,
            currency: "NGN",
            status: "successful",
          },
        },
      };

      mockAxiosInstance.get.mockResolvedValueOnce(mockResponse);

      const result = await service.verifyTransaction("12345");

      expect(result).toEqual({
        status: "success",
        message: "Transaction verified",
        data: expect.objectContaining({
          id: 12345,
          status: "successful",
        }),
      });

      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/v3/transactions/12345/verify");
    });
  });

  describe("findTransactionByReference", () => {
    it("returns a transaction found by its reference", async () => {
      const transaction = {
        id: 12345,
        tx_ref: "booking-123",
        flw_ref: "flw-123",
        amount: 10000,
        charged_amount: 10000,
        currency: "NGN",
        status: "successful",
        created_at: "2026-08-02T20:00:00.000Z",
      };
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { status: "success", message: "ok", data: transaction },
      });

      await expect(service.findTransactionByReference("booking-123")).resolves.toEqual(transaction);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/v3/transactions/verify_by_reference", {
        params: { tx_ref: "booking-123" },
      });
    });

    it("returns null when Flutterwave confirms the reference does not exist", async () => {
      mockAxiosInstance.get.mockRejectedValueOnce(
        createAxiosErrorWithResponse(404, {
          status: "error",
          message: "Transaction not found",
        }),
      );

      await expect(service.findTransactionByReference("booking-123")).resolves.toBeNull();
    });

    it.each([
      "No transaction was found for this id",
      "Transaction not found",
      "no transaction was found for this id.",
    ])("returns null for a missing transaction message: %s", async (message) => {
      mockAxiosInstance.get.mockRejectedValueOnce(
        createAxiosErrorWithResponse(400, {
          status: "error",
          message,
        }),
      );

      await expect(service.findTransactionByReference("booking-123")).resolves.toBeNull();
    });

    it("preserves unrelated bad request errors", async () => {
      mockAxiosInstance.get.mockRejectedValueOnce(
        createAxiosErrorWithResponse(400, {
          status: "error",
          message: "Invalid transaction reference",
        }),
      );

      await expect(service.findTransactionByReference("booking-123")).rejects.toMatchObject({
        message: "Invalid transaction reference",
        statusCode: HttpStatus.BAD_REQUEST,
      });
    });
  });

  describe("initiatePayout", () => {
    it("should initiate payout successfully", async () => {
      const mockResponse = {
        data: {
          status: "success",
          message: "Transfer initiated",
          data: {
            id: 12345,
            account_number: "1234567890",
            bank_code: "044",
            full_name: "Test Account",
            amount: 15000,
            status: "NEW",
            reference: "payout-ref-123",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      const result = await service.initiatePayout({
        bankDetails: {
          bankCode: "044",
          accountNumber: "1234567890",
        },
        amount: 15000,
        reference: "payout-ref-123",
        bookingId: "booking-123",
        bookingReference: "BR-123",
      });

      expect(result.success).toBe(true);
      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/transfers",
        expect.objectContaining({
          account_bank: "044",
          account_number: "1234567890",
          amount: 15000,
          currency: "NGN",
          reference: "payout-ref-123",
        }),
      );
    });

    it("should return failure when payout fails", async () => {
      const mockResponse = {
        data: {
          status: "error",
          message: "Insufficient funds",
          data: null,
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      const result = await service.initiatePayout({
        bankDetails: {
          bankCode: "044",
          accountNumber: "1234567890",
        },
        amount: 15000,
        reference: "payout-ref-123",
        bookingId: "booking-123",
        bookingReference: "BR-123",
      });

      expect(result.success).toBe(false);
      expect(result.data).toEqual({ message: "Insufficient funds" });
    });

    it("should throw when payout outcome is unknown", async () => {
      const networkError = new axios.AxiosError("Network Error");
      networkError.request = {};
      mockAxiosInstance.post.mockRejectedValueOnce(networkError);

      await expect(
        service.initiatePayout({
          bankDetails: {
            bankCode: "044",
            accountNumber: "1234567890",
          },
          amount: 15000,
          reference: "payout-ref-123",
          bookingId: "booking-123",
          bookingReference: "BR-123",
        }),
      ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    });

    it.each([HttpStatus.CONFLICT, HttpStatus.SERVICE_UNAVAILABLE])(
      "should throw when payout returns uncertain HTTP status %s",
      async (statusCode) => {
        mockAxiosInstance.post.mockRejectedValueOnce(
          createAxiosErrorWithResponse(statusCode, {
            status: "error",
            message: "Payout outcome is uncertain",
          }),
        );

        await expect(
          service.initiatePayout({
            bankDetails: {
              bankCode: "044",
              accountNumber: "1234567890",
            },
            amount: 15000,
            reference: "payout-ref-123",
            bookingId: "booking-123",
            bookingReference: "BR-123",
          }),
        ).rejects.toMatchObject({
          message: "Payout outcome is uncertain",
          statusCode,
        });
      },
    );
  });

  describe("findTransferByReference", () => {
    it("should return the matching transfer", async () => {
      const transfer = {
        id: 12345,
        reference: "payout-ref-123",
        status: "NEW",
      };
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: {
          status: "success",
          message: "Transfers fetched",
          data: [transfer],
        },
      });

      await expect(service.findTransferByReference("payout-ref-123")).resolves.toEqual(transfer);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/v3/transfers", {
        params: { reference: "payout-ref-123" },
      });
    });

    it("should return null when the transfer does not exist", async () => {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: {
          status: "success",
          message: "Transfers fetched",
          data: [],
        },
      });

      await expect(service.findTransferByReference("missing")).resolves.toBeNull();
    });
  });

  describe("initiateRefund", () => {
    const validRefundOptions: RefundOptions = {
      transactionId: "12345",
      amount: 5000,
      idempotencyKey: "refund_payment-123_test-uuid",
    };

    it("should initiate refund successfully", async () => {
      const mockResponse = {
        data: {
          status: "success",
          message: "Refund initiated",
          data: {
            id: 67890,
            account_id: 123,
            tx_id: 12345,
            flw_ref: "FLW-MOCK-REF",
            wallet_id: 456,
            amount_refunded: 5000,
            status: "completed",
            destination: "card",
            meta: {},
            created_at: "2024-01-15T10:00:00.000Z",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      const result = await service.initiateRefund(validRefundOptions);

      expect(result).toEqual({
        success: true,
        refundId: 67890,
        amountRefunded: 5000,
        status: "completed",
      });

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/transactions/12345/refund",
        { amount: 5000 },
        {
          headers: {
            "X-Idempotency-Key": "refund_payment-123_test-uuid",
          },
        },
      );
    });

    it("should include Flutterwave V3 callbackurl when provided", async () => {
      const optionsWithCallback: RefundOptions = {
        ...validRefundOptions,
        callbackUrl: "https://example.com/refund-callback",
      };

      const mockResponse = {
        data: {
          status: "success",
          message: "Refund initiated",
          data: {
            id: 67890,
            account_id: 123,
            tx_id: 12345,
            flw_ref: "FLW-MOCK-REF",
            wallet_id: 456,
            amount_refunded: 5000,
            status: "completed",
            destination: "card",
            meta: {},
            created_at: "2024-01-15T10:00:00.000Z",
          },
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      await service.initiateRefund(optionsWithCallback);

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/v3/transactions/12345/refund",
        {
          amount: 5000,
          callbackurl: "https://example.com/refund-callback",
        },
        {
          headers: {
            "X-Idempotency-Key": "refund_payment-123_test-uuid",
          },
        },
      );
    });

    it("should return failure when API returns non-success status", async () => {
      const mockResponse = {
        data: {
          status: "error",
          message: "Transaction not found",
          data: null,
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      const result = await service.initiateRefund(validRefundOptions);

      expect(result).toEqual({
        success: false,
        error: "Transaction not found",
      });
    });

    it("should return failure when API returns success but no data", async () => {
      const mockResponse = {
        data: {
          status: "success",
          message: "Refund initiated",
          data: null,
        },
      };

      mockAxiosInstance.post.mockResolvedValueOnce(mockResponse);

      const result = await service.initiateRefund(validRefundOptions);

      expect(result).toEqual({
        success: false,
        error: "Refund initiated",
      });
    });

    it("should handle FlutterwaveError from handleError", async () => {
      // When the post method throws, handleError wraps it as FlutterwaveError
      // The catch block in initiateRefund then extracts the message
      const flutterwaveError = new FlutterwaveError("Invalid transaction ID", "INVALID_TX");
      mockAxiosInstance.post.mockRejectedValueOnce(flutterwaveError);

      const result = await service.initiateRefund(validRefundOptions);

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid transaction ID");
    });

    it("should throw network errors for caller to handle as uncertain state", async () => {
      // Network errors should be thrown so caller can distinguish uncertain states
      // from explicit rejections and handle appropriately (e.g., REFUND_ERROR vs REFUND_FAILED)
      const networkError = new FlutterwaveError(
        "Network error: Unable to reach Flutterwave servers",
        "NETWORK_ERROR",
      );
      mockAxiosInstance.post.mockRejectedValueOnce(networkError);

      await expect(service.initiateRefund(validRefundOptions)).rejects.toMatchObject({
        message: "Network error: Unable to reach Flutterwave servers",
        code: "NETWORK_ERROR",
      });
    });

    it("should throw unknown errors for caller to handle as uncertain state", async () => {
      // Unknown errors should be thrown wrapped as FlutterwaveError with UNEXPECTED_ERROR code
      const unknownError = new Error("Something unexpected happened");
      mockAxiosInstance.post.mockRejectedValueOnce(unknownError);

      await expect(service.initiateRefund(validRefundOptions)).rejects.toMatchObject({
        message: expect.stringContaining("Something unexpected happened"),
        code: "UNEXPECTED_ERROR",
      });
    });

    it("should return HTTP errors from Flutterwave API as failure response", async () => {
      // HTTP errors (like 404 "Transaction not found") should be handled by handleError
      // and returned as {success: false, error: "..."} instead of being thrown
      const httpError = createAxiosErrorWithResponse(404, {
        status: "error",
        message: "Transaction not found",
        data: null,
      });
      mockAxiosInstance.post.mockRejectedValueOnce(httpError);

      const result = await service.initiateRefund(validRefundOptions);

      expect(result).toEqual({
        success: false,
        error: "Transaction not found",
      });
    });

    it.each([409, 503])("should throw uncertain HTTP status %s", async (statusCode) => {
      const httpError = createAxiosErrorWithResponse(statusCode, {
        status: "error",
        message: "Refund outcome uncertain",
      });
      mockAxiosInstance.post.mockRejectedValueOnce(httpError);

      await expect(service.initiateRefund(validRefundOptions)).rejects.toMatchObject({
        statusCode,
      });
    });
  });

  describe("fetchRefund", () => {
    it("fetches a refund by its Flutterwave V3 refund ID", async () => {
      const refund = {
        id: 67890,
        amount_refunded: 5000,
        status: "completed-mpgs",
        flw_ref: "FLW-MOCK-REF",
        comment: null,
        settlement_id: "123",
        meta: {},
        created_at: "2024-01-15T10:00:00.000Z",
        account_id: 123,
        transaction_id: 12345,
      };
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: {
          status: "success",
          message: "Refund fetched",
          data: refund,
        },
      });

      await expect(service.fetchRefund("67890")).resolves.toEqual(refund);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/v3/refunds/67890");
    });

    it.each([
      { status: "error", message: "Refund not found", data: undefined },
      { status: "success", message: "Refund data missing", data: undefined },
    ])("rejects an invalid provider response: $message", async (response) => {
      mockAxiosInstance.get.mockResolvedValueOnce({ data: response });

      await expect(service.fetchRefund("67890")).rejects.toMatchObject({
        code: "REFUND_FETCH_FAILED",
      });
    });

    it("throws provider lookup failures", async () => {
      mockAxiosInstance.get.mockRejectedValueOnce(
        createAxiosErrorWithResponse(503, {
          status: "error",
          message: "Service unavailable",
        }),
      );

      await expect(service.fetchRefund("67890")).rejects.toMatchObject({
        statusCode: 503,
      });
    });
  });

  describe("resolveBankAccount", () => {
    const success = {
      status: "success",
      data: {
        account_number: "0123456789",
        account_name: "  JOHN DOE  ",
        bank_code: "058",
      },
    };

    it("returns the trimmed resolved account", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({ data: success });

      await expect(service.resolveBankAccount("058", "0123456789")).resolves.toEqual({
        accountNumber: "0123456789",
        accountName: "JOHN DOE",
        bankCode: "058",
      });
      expect(mockAxiosInstance.post).toHaveBeenCalledWith("/v3/accounts/resolve", {
        account_bank: "058",
        account_number: "0123456789",
      });
    });

    it("falls back to the requested bank code when the provider omits it", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({
        data: {
          status: "success",
          data: { account_number: "0123456789", account_name: "JOHN DOE" },
        },
      });

      await expect(service.resolveBankAccount("058", "0123456789")).resolves.toMatchObject({
        bankCode: "058",
      });
    });

    it("rejects an invalid provider payload", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({
        data: { status: "success", data: { account_number: "" } },
      });

      await expect(service.resolveBankAccount("058", "0123456789")).rejects.toMatchObject({
        code: "INVALID_ACCOUNT_RESOLUTION_RESPONSE",
        statusCode: HttpStatus.BAD_GATEWAY,
      });
    });

    it("rejects a resolved account number that does not match the request", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({
        data: {
          status: "success",
          data: { account_number: "9999999999", account_name: "JOHN DOE", bank_code: "058" },
        },
      });

      await expect(service.resolveBankAccount("058", "0123456789")).rejects.toMatchObject({
        code: "ACCOUNT_RESOLUTION_MISMATCH",
        statusCode: HttpStatus.BAD_GATEWAY,
      });
    });

    it("rejects a resolved bank code that does not match the request", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({
        data: {
          status: "success",
          data: { account_number: "0123456789", account_name: "JOHN DOE", bank_code: "011" },
        },
      });

      await expect(service.resolveBankAccount("058", "0123456789")).rejects.toMatchObject({
        code: "ACCOUNT_RESOLUTION_MISMATCH",
      });
    });

    it.each([HttpStatus.BAD_REQUEST, HttpStatus.NOT_FOUND, HttpStatus.UNPROCESSABLE_ENTITY])(
      "preserves Flutterwave %s as an unresolved-style client error",
      async (statusCode) => {
        mockAxiosInstance.post.mockRejectedValueOnce(
          createAxiosErrorWithResponse(statusCode, {
            message: "Account not found",
            data: { code: "ACCOUNT_NOT_FOUND" },
          }),
        );

        await expect(service.resolveBankAccount("058", "0123456789")).rejects.toMatchObject({
          message: "Account not found",
          code: "ACCOUNT_NOT_FOUND",
          statusCode,
        });
      },
    );

    it.each([HttpStatus.UNAUTHORIZED, HttpStatus.REQUEST_TIMEOUT, HttpStatus.TOO_MANY_REQUESTS])(
      "preserves Flutterwave %s as a provider-unavailable status",
      async (statusCode) => {
        mockAxiosInstance.post.mockRejectedValueOnce(
          createAxiosErrorWithResponse(statusCode, {
            message: "Temporarily unavailable",
            data: { code: "PROVIDER_UNAVAILABLE" },
          }),
        );

        await expect(service.resolveBankAccount("058", "0123456789")).rejects.toMatchObject({
          statusCode,
          code: "PROVIDER_UNAVAILABLE",
        });
      },
    );
  });

  describe("listNigerianBanks", () => {
    it("GETs /v3/banks/NG and returns [{ code, name }] sorted by name", async () => {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: {
          status: "success",
          data: [
            { id: 20, code: "057", name: "Zenith Bank" },
            { code: "058", name: "GTBank" },
            { id: 1, code: "044", name: "Access Bank" },
          ],
        },
      });

      await expect(service.listNigerianBanks()).resolves.toEqual([
        { code: "044", name: "Access Bank" },
        { code: "058", name: "GTBank" },
        { code: "057", name: "Zenith Bank" },
      ]);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/v3/banks/NG");
    });

    it("reuses a successful bank list for a second immediate call", async () => {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: {
          status: "success",
          data: [
            { id: 20, code: "057", name: "Zenith Bank" },
            { code: "058", name: "GTBank" },
            { id: 1, code: "044", name: "Access Bank" },
          ],
        },
      });
      const expected = [
        { code: "044", name: "Access Bank" },
        { code: "058", name: "GTBank" },
        { code: "057", name: "Zenith Bank" },
      ];

      await expect(service.listNigerianBanks()).resolves.toEqual(expected);
      await expect(service.listNigerianBanks()).resolves.toEqual(expected);
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(1);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/v3/banks/NG");
    });

    it.each([
      {
        name: "non-success status",
        payload: { status: "error", data: [{ code: "058", name: "GTBank" }] },
      },
      {
        name: "non-array data",
        payload: { status: "success", data: { code: "058", name: "GTBank" } },
      },
      {
        name: "empty bank code",
        payload: { status: "success", data: [{ code: "", name: "GTBank" }] },
      },
      {
        name: "empty bank name",
        payload: { status: "success", data: [{ code: "058", name: "" }] },
      },
      { name: "missing bank code", payload: { status: "success", data: [{ name: "GTBank" }] } },
    ])("rejects a malformed provider payload: $name", async ({ payload }) => {
      mockAxiosInstance.get.mockResolvedValueOnce({ data: payload });

      await expect(service.listNigerianBanks()).rejects.toMatchObject({
        name: "FlutterwaveError",
        statusCode: HttpStatus.BAD_GATEWAY,
      });
    });

    it("maps an unavailable provider response through handleError", async () => {
      mockAxiosInstance.get.mockRejectedValueOnce(
        createAxiosErrorWithResponse(HttpStatus.SERVICE_UNAVAILABLE, {
          status: "error",
          message: "Service unavailable",
        }),
      );

      await expect(service.listNigerianBanks()).rejects.toMatchObject({
        name: "FlutterwaveError",
        message: "Service unavailable",
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
      });
    });
  });
});
