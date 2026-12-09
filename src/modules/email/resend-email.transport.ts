import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PinoLogger } from "nestjs-pino";
import { Resend } from "resend";
import { EnvConfig } from "src/config/env.config";
import { getErrorMessage, toLogError } from "../../common/logging/error-logging.helper";
import { EmailDeliveryFailedException, EmailProviderResponseException } from "./email.error";
import { getFromAddress } from "./email.helper";
import { EmailPayload, EmailSendResult, EmailTransport } from "./email.interface";

@Injectable()
export class ResendEmailTransport implements EmailTransport {
  private readonly provider = "resend";
  private readonly resend: Resend;
  private readonly from: string;

  constructor(
    private readonly configService: ConfigService<EnvConfig>,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(ResendEmailTransport.name);
    const apiKey = this.configService.get("RESEND_API_KEY", { infer: true });
    this.resend = new Resend(apiKey);
    this.from = getFromAddress(this.configService);
    this.logger.info("Resend email transport initialized");
  }

  async sendEmail({ to, subject, html, idempotencyKey }: EmailPayload): Promise<EmailSendResult> {
    const recipientDomain = to.includes("@") ? to.split("@")[1] : "unknown";
    let result: EmailSendResult;
    try {
      result = await this.resend.emails.send(
        {
          from: this.from,
          to,
          subject,
          html,
        },
        { idempotencyKey },
      );
    } catch (error) {
      this.logger.error(
        {
          provider: this.provider,
          recipientDomain,
          err: toLogError(error),
        },
        "Failed to send email via Resend",
      );
      throw new EmailDeliveryFailedException("Resend request failed", {
        provider: this.provider,
        recipientDomain,
        cause: getErrorMessage(error),
      });
    }

    if (result.error) {
      const errorRecord =
        typeof result.error === "object" && result.error !== null
          ? (result.error as Record<string, unknown>)
          : null;
      const rawCode =
        errorRecord?.name ?? errorRecord?.code ?? errorRecord?.statusCode ?? result.error;
      const normalizedErrorCode =
        typeof rawCode === "string" || typeof rawCode === "number" ? rawCode.toString() : "unknown";
      const statusCode =
        typeof errorRecord?.statusCode === "number" ? errorRecord.statusCode : undefined;
      const errorMessage =
        typeof errorRecord?.message === "string" && errorRecord.message.length > 0
          ? errorRecord.message
          : undefined;

      this.logger.error(
        {
          provider: this.provider,
          recipientDomain,
          errorCode: normalizedErrorCode,
          ...(statusCode !== undefined && { statusCode }),
          ...(errorMessage && { errorMessage }),
        },
        "Email API returned error",
      );

      throw new EmailProviderResponseException(this.provider, {
        providerErrorCode: normalizedErrorCode,
        ...(statusCode !== undefined && { statusCode }),
        ...(errorMessage && { errorMessage }),
      });
    }

    this.logger.info(
      {
        provider: this.provider,
        messageId: result.data?.id ?? "unknown",
      },
      "Email sent successfully",
    );

    return result;
  }
}
