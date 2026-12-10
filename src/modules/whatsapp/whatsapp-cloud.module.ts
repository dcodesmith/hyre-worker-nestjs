import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { MetaWebhookGuard } from "./meta-webhook.guard";
import { MetaWhatsAppClient } from "./meta-whatsapp.client";

@Module({
  imports: [ConfigModule],
  providers: [MetaWhatsAppClient, MetaWebhookGuard],
  exports: [MetaWhatsAppClient, MetaWebhookGuard],
})
export class WhatsAppCloudModule {}
