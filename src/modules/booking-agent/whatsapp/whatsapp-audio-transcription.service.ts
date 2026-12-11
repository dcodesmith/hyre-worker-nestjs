import { Buffer } from "node:buffer";
import { Inject, Injectable } from "@nestjs/common";
import { PinoLogger } from "nestjs-pino";
import { toFile } from "openai/uploads";
import { OPENAI_SDK_CLIENT, type OpenAiSdkClient } from "../../openai-sdk/openai-sdk.tokens";
import { MetaWhatsAppClient } from "../../whatsapp/meta-whatsapp.client";
import {
  WHATSAPP_AUDIO_MAX_BYTES,
  WHATSAPP_AUDIO_TRANSCRIPTION_TIMEOUT_MS,
} from "../booking-agent.const";

@Injectable()
export class WhatsAppAudioTranscriptionService {
  constructor(
    @Inject(OPENAI_SDK_CLIENT) private readonly openaiClient: OpenAiSdkClient,
    private readonly metaClient: MetaWhatsAppClient,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(WhatsAppAudioTranscriptionService.name);
  }

  async transcribeInboundAudio(input: {
    mediaId?: string | null;
    mediaContentType?: string | null;
    traceId: string;
  }): Promise<string | null> {
    const { mediaId, mediaContentType, traceId } = input;
    if (!mediaId) {
      return null;
    }
    if (!this.isAudioContentType(mediaContentType)) {
      return null;
    }

    const downloaded = await this.metaClient.downloadMedia({
      mediaId,
      maxBytes: WHATSAPP_AUDIO_MAX_BYTES,
    });
    const transcript = await this.transcribeAudioBinary(
      downloaded.bytes,
      mediaContentType ?? downloaded.mimeType,
    );
    const normalizedTranscript = transcript.trim();

    if (!normalizedTranscript) {
      this.logger.warn({ traceId }, "Audio transcription returned empty text");
      return null;
    }

    return normalizedTranscript;
  }

  private isAudioContentType(contentType?: string | null): boolean {
    if (!contentType) {
      return true;
    }
    return contentType.toLowerCase().startsWith("audio/");
  }

  private async transcribeAudioBinary(
    audioBytes: Uint8Array,
    mediaContentType: string | null = "audio/ogg",
  ): Promise<string> {
    const contentType = mediaContentType ?? "audio/ogg";
    const extension = this.resolveFileExtension(contentType);
    const file = await toFile(Buffer.from(audioBytes), `voice-note${extension}`, {
      type: contentType,
    });

    const transcription = await this.openaiClient.audio.transcriptions.create(
      {
        file,
        model: "gpt-4o-mini-transcribe",
        response_format: "text",
      },
      {
        timeout: WHATSAPP_AUDIO_TRANSCRIPTION_TIMEOUT_MS,
        maxRetries: 0,
      },
    );

    if (typeof transcription === "string") {
      return transcription;
    }

    return "";
  }

  private resolveFileExtension(contentType: string | null | undefined): string {
    const normalized = (contentType ?? "").toLowerCase();
    if (normalized.includes("mpeg") || normalized.includes("mp3")) return ".mp3";
    if (normalized.includes("wav")) return ".wav";
    if (normalized.includes("webm")) return ".webm";
    if (normalized.includes("mp4") || normalized.includes("m4a")) return ".m4a";
    return ".ogg";
  }
}
