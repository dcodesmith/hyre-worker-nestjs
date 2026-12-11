import { Prisma } from "@prisma/client";
import type { JobsOptions } from "bullmq";

export const WHATSAPP_SERVICE_WINDOW_HOURS = 24;
export const WHATSAPP_PROCESSING_LOCK_TTL_MS = 60_000;
export const WHATSAPP_OUTBOX_PROCESSING_TTL_MS = 30_000;
export const WHATSAPP_AUDIO_MAX_BYTES = 10 * 1024 * 1024;
export const WHATSAPP_AUDIO_TRANSCRIPTION_TIMEOUT_MS = 25_000;

export const WHATSAPP_DEFAULT_JOB_ATTEMPTS = 3;
export const WHATSAPP_DEFAULT_BACKOFF_MS = 2_000;
export const WHATSAPP_DEFAULT_REMOVE_ON_COMPLETE = 100;
export const WHATSAPP_DEFAULT_REMOVE_ON_FAIL = 50;
export const WHATSAPP_OUTBOX_MAX_ATTEMPTS = 5;
export const WHATSAPP_OUTBOX_BASE_RETRY_MS = 5_000;
export const WHATSAPP_CAR_SEARCH_TIMEOUT_MS = 8_000;
export const WHATSAPP_INACTIVITY_NUDGE_DELAY_MS = 10 * 60 * 1000;
export const WHATSAPP_INACTIVITY_CLEAR_DELAY_MS = 5 * 60 * 1000;

export const WHATSAPP_QUEUE_DEFAULT_JOB_OPTIONS: Pick<
  JobsOptions,
  "attempts" | "backoff" | "removeOnComplete" | "removeOnFail"
> = {
  attempts: WHATSAPP_DEFAULT_JOB_ATTEMPTS,
  backoff: { type: "exponential", delay: WHATSAPP_DEFAULT_BACKOFF_MS },
  removeOnComplete: WHATSAPP_DEFAULT_REMOVE_ON_COMPLETE,
  removeOnFail: WHATSAPP_DEFAULT_REMOVE_ON_FAIL,
};

export const WHATSAPP_LOCK_ACQUIRE_MAX_WAIT_MS = WHATSAPP_PROCESSING_LOCK_TTL_MS;
export const WHATSAPP_LOCK_ACQUIRE_INITIAL_BACKOFF_MS = 200;
export const WHATSAPP_LOCK_ACQUIRE_MAX_BACKOFF_MS = 2_000;
export const WHATSAPP_LOCK_ACQUIRE_JITTER_MS = 150;

export const WHATSAPP_OUTBOX_QUEUE_JOB_OPTIONS: Pick<
  JobsOptions,
  "attempts" | "backoff" | "removeOnComplete" | "removeOnFail"
> = {
  ...WHATSAPP_QUEUE_DEFAULT_JOB_OPTIONS,
  attempts: WHATSAPP_OUTBOX_MAX_ATTEMPTS,
  backoff: { type: "exponential", delay: WHATSAPP_OUTBOX_BASE_RETRY_MS },
};

export const INBOUND_MESSAGE_CONTEXT_SELECT = Prisma.validator<Prisma.WhatsAppMessageSelect>()({
  id: true,
  conversationId: true,
  direction: true,
  kind: true,
  body: true,
  mediaUrl: true,
  mediaContentType: true,
  status: true,
  rawPayload: true,
  conversation: {
    select: {
      id: true,
      phoneE164: true,
      profileName: true,
      status: true,
      windowExpiresAt: true,
      lastInboundAt: true,
    },
  },
});

export function computeOutboxRetryDelayMs(attemptsMade: number): number {
  const cappedAttempts = Math.max(1, Math.min(attemptsMade, WHATSAPP_OUTBOX_MAX_ATTEMPTS));
  const delay = WHATSAPP_OUTBOX_BASE_RETRY_MS * 2 ** (cappedAttempts - 1);
  // Cap at 15 minutes per retry window.
  return Math.min(delay, 15 * 60 * 1000);
}
