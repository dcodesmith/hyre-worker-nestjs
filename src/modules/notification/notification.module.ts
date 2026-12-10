import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { BullBoardModule } from "@bull-board/nestjs";
import { BullModule } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { NOTIFICATIONS_QUEUE } from "src/config/constants";
import { AuthModule } from "../auth/auth.module";
import { EmailModule } from "../email/email.module";
import { WhatsAppCloudModule } from "../whatsapp/whatsapp-cloud.module";
import { BookingCancellationHandler } from "./handlers/booking-cancellation.handler";
import { BookingConfirmedHandler } from "./handlers/booking-confirmed.handler";
import { BookingExtensionConfirmedHandler } from "./handlers/booking-extension-confirmed.handler";
import { BookingReminderHandler } from "./handlers/booking-reminder.handler";
import { BookingStatusChangedHandler } from "./handlers/booking-status-changed.handler";
import { BookingUpdatedHandler } from "./handlers/booking-updated.handler";
import { ChauffeurAssignedHandler } from "./handlers/chauffeur-assigned.handler";
import { FlightStatusUpdatedHandler } from "./handlers/flight-status-updated.handler";
import { PayoutStatusChangedHandler } from "./handlers/payout-status-changed.handler";
import { ReferralRewardReleasedHandler } from "./handlers/referral-reward-released.handler";
import { RefundStatusChangedHandler } from "./handlers/refund-status-changed.handler";
import { ReviewReceivedHandler } from "./handlers/review-received.handler";
import { NotificationProcessor } from "./notification.processor";
import { NotificationService } from "./notification.service";
import { NotificationOutboxScheduler } from "./notification-outbox.scheduler";
import { NotificationOutboxService } from "./notification-outbox.service";
import { PushService } from "./push.service";
import { PushTokenController } from "./push-token.controller";
import { PushTokenService } from "./push-token.service";
import { RecipientChannelResolverService } from "./recipient-channel-resolver.service";
import { WhatsAppService } from "./whatsapp.service";

@Module({
  imports: [
    ConfigModule,
    BullModule.registerQueue({
      name: NOTIFICATIONS_QUEUE,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 2000,
        },
        removeOnComplete: 100, // Keep last 100 successful jobs
        removeOnFail: 50, // Keep last 50 failed jobs
      },
    }),
    BullBoardModule.forFeature({
      name: NOTIFICATIONS_QUEUE,
      adapter: BullMQAdapter,
    }),
    AuthModule,
    EmailModule,
    WhatsAppCloudModule,
  ],
  controllers: [PushTokenController],
  providers: [
    NotificationService,
    NotificationProcessor,
    NotificationOutboxService,
    NotificationOutboxScheduler,
    WhatsAppService,
    PushService,
    PushTokenService,
    RecipientChannelResolverService,
    ChauffeurAssignedHandler,
    BookingStatusChangedHandler,
    BookingReminderHandler,
    BookingCancellationHandler,
    BookingConfirmedHandler,
    BookingExtensionConfirmedHandler,
    BookingUpdatedHandler,
    ReviewReceivedHandler,
    FlightStatusUpdatedHandler,
    ReferralRewardReleasedHandler,
    PayoutStatusChangedHandler,
    RefundStatusChangedHandler,
  ],
  exports: [
    NotificationService,
    NotificationOutboxService,
    WhatsAppService,
    PushTokenService,
    RecipientChannelResolverService,
    ChauffeurAssignedHandler,
    BookingStatusChangedHandler,
    BookingReminderHandler,
    BookingCancellationHandler,
    BookingConfirmedHandler,
    BookingExtensionConfirmedHandler,
    BookingUpdatedHandler,
    ReviewReceivedHandler,
    FlightStatusUpdatedHandler,
    ReferralRewardReleasedHandler,
    PayoutStatusChangedHandler,
    RefundStatusChangedHandler,
    BullModule,
  ],
})
export class NotificationModule {}
