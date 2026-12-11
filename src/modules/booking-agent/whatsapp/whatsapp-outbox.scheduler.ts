import { InjectQueue } from "@nestjs/bullmq";
import { Injectable } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import type { Queue } from "bullmq";
import { PinoLogger } from "nestjs-pino";
import { toLogError } from "../../../common/logging/error-logging.helper";
import { PROCESS_WHATSAPP_OUTBOX_JOB, WHATSAPP_AGENT_QUEUE } from "../../../config/constants";
import { WHATSAPP_OUTBOX_QUEUE_JOB_OPTIONS } from "../booking-agent.const";
import type { ProcessWhatsAppOutboxJobData } from "../booking-agent.interface";
import { WhatsAppPersistenceService } from "./whatsapp-persistence.service";

@Injectable()
export class WhatsAppOutboxScheduler {
  constructor(
    private readonly persistenceService: WhatsAppPersistenceService,
    private readonly logger: PinoLogger,
    @InjectQueue(WHATSAPP_AGENT_QUEUE)
    private readonly whatsappAgentQueue: Queue<ProcessWhatsAppOutboxJobData>,
  ) {
    this.logger.setContext(WhatsAppOutboxScheduler.name);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async sweepPendingOutbox(): Promise<void> {
    try {
      const now = new Date();
      const minuteBucket = Math.floor(now.getTime() / 60_000);
      const outboxIds = await this.persistenceService.findRetryableOutboxIds(now);
      for (const outboxId of outboxIds) {
        await this.whatsappAgentQueue.add(
          PROCESS_WHATSAPP_OUTBOX_JOB,
          { outboxId },
          {
            ...WHATSAPP_OUTBOX_QUEUE_JOB_OPTIONS,
            jobId: `whatsapp-outbox-sweep_${outboxId}_${minuteBucket}`,
          },
        );
      }
    } catch (error) {
      this.logger.error({ err: toLogError(error) }, "Failed to sweep WhatsApp outbox rows");
    }
  }
}
