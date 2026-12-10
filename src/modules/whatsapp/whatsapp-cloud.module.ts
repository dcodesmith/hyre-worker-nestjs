import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { MetaWhatsAppClient } from "./meta-whatsapp.client";

@Module({
  imports: [ConfigModule],
  providers: [MetaWhatsAppClient],
  exports: [MetaWhatsAppClient],
})
export class WhatsAppCloudModule {}
