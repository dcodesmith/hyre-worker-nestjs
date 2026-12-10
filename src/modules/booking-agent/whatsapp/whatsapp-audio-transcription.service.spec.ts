import { Test } from "@nestjs/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { OPENAI_SDK_CLIENT } from "../../openai-sdk/openai-sdk.tokens";
import { MetaWhatsAppClient } from "../../whatsapp/meta-whatsapp.client";
import { WHATSAPP_AUDIO_MAX_BYTES } from "../booking-agent.const";
import { WhatsAppAudioTranscriptionService } from "./whatsapp-audio-transcription.service";

describe("WhatsAppAudioTranscriptionService", () => {
  let service: WhatsAppAudioTranscriptionService;
  let createTranscriptionMock: ReturnType<typeof vi.fn>;
  let downloadMediaMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    createTranscriptionMock = vi.fn().mockResolvedValue("Book a black Prado tomorrow at 9am");
    downloadMediaMock = vi.fn().mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: "audio/ogg",
    });

    const module = await Test.createTestingModule({
      providers: [
        WhatsAppAudioTranscriptionService,
        {
          provide: OPENAI_SDK_CLIENT,
          useValue: {
            audio: {
              transcriptions: {
                create: createTranscriptionMock,
              },
            },
          },
        },
        {
          provide: MetaWhatsAppClient,
          useValue: {
            downloadMedia: downloadMediaMock,
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    service = module.get(WhatsAppAudioTranscriptionService);
  });

  it("downloads Meta audio media and transcribes with a bounded timeout", async () => {
    const transcript = await service.transcribeInboundAudio({
      mediaId: "media_123456",
      mediaContentType: "audio/ogg",
      traceId: "conv-1:msg-1",
    });

    expect(transcript).toBe("Book a black Prado tomorrow at 9am");
    expect(downloadMediaMock).toHaveBeenCalledExactlyOnceWith({
      mediaId: "media_123456",
      maxBytes: WHATSAPP_AUDIO_MAX_BYTES,
    });
    expect(createTranscriptionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-4o-mini-transcribe",
        response_format: "text",
      }),
      {
        timeout: 25_000,
        maxRetries: 0,
      },
    );
  });

  it("returns null for missing mediaId or non-audio mime types", async () => {
    await expect(
      service.transcribeInboundAudio({
        mediaId: null,
        mediaContentType: "audio/ogg",
        traceId: "conv-1:msg-1",
      }),
    ).resolves.toBeNull();

    await expect(
      service.transcribeInboundAudio({
        mediaId: "media_123456",
        mediaContentType: "image/jpeg",
        traceId: "conv-1:msg-1",
      }),
    ).resolves.toBeNull();

    expect(downloadMediaMock).not.toHaveBeenCalled();
  });

  it("returns null when OpenAI returns blank transcript", async () => {
    createTranscriptionMock.mockResolvedValueOnce("   ");

    await expect(
      service.transcribeInboundAudio({
        mediaId: "media_123456",
        mediaContentType: "audio/ogg",
        traceId: "conv-1:msg-1",
      }),
    ).resolves.toBeNull();
  });
});
